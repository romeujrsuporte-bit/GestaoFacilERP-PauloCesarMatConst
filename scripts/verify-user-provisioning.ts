/**
 * Testes automatizados para validar a correção do provisionamento de usuários do Gestão Fácil ERP:
 * 1. Timeout no setDoc com documento confirmado no servidor -> sucesso sem regravação
 * 2. Timeout no setDoc com documento ainda ausente -> estado inconclusivo seguro (sem sobrescrita precipitada)
 * 3. Retentativa explícita após TIMEOUT_INCONCLUSIVE com mesmo UID -> 0 escritas quando já concluído
 * 4. Divergência de e-mail (caso Sheila) -> bloqueio IDENTITY_MISMATCH sem atualizar e-mail automaticamente
 * 5. Conta existente vinculada a outra empresa/perfil -> bloqueio EXISTING_ACCOUNT_CONFLICT (0 escritas)
 * 6. Conta Auth pré-existente antiga sem /users/{uid} -> bloqueio exigindo confirmação explícita
 * 7. Atualização/reparo legítimo -> preserva createdAt e e-mail original
 * 8. Diferenciação precisa entre PERMISSION_DENIED, QUOTA_EXCEEDED, UNAVAILABLE, TIMEOUT_INCONCLUSIVE e WRITE_FAILED
 * 9. Pós-timeout com documento divergente no servidor -> não declara falso sucesso
 * 10. Isolamento e encerramento completo da instância secundária de Firebase Authentication
 *
 * Execução: npx tsx scripts/verify-user-provisioning.ts
 * Não acessa nem modifica nenhum dado real no Firestore.
 */

import assert from 'node:assert/strict';
import { getApps } from 'firebase/app';
import {
  app,
  auth,
  UserProfileDoc,
  UserProvisioningError,
  UserProfileDocIO,
  writeAndVerifyUserProfileDoc,
  withIsolatedSecondaryAuth,
  matchesExpectedUserProfile,
  hasEmailIdentityMismatch,
} from '../src/services/firebase';
import { User } from '../src/types';

function makeTestUser(overrides: Partial<User> = {}): User {
  return {
    id: 'usr-test-01',
    name: 'Sheila Operadora',
    login: 'sheila',
    email: 'sheila.teste@gmail.com',
    role: 'balconista',
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
    updatedAt: '2026-12-04T12:00:00.000Z',
    permissions: {
      canViewCosts: false,
      canEditProducts: true,
      canDeleteRecords: false,
      canCancelSales: false,
      canAuthorizeDiscount: false,
      maxDiscountPercent: 5,
      canAccessFinancial: false,
      canAccessProduction: false,
      canAccessPurchases: false,
      canManageUsers: false,
      canAdjustStock: false,
      canCloseCashRegister: true,
    },
    ...overrides,
  };
}

function makeServerDoc(uid: string, overrides: Partial<UserProfileDoc> = {}): UserProfileDoc {
  return {
    uid,
    erpUserId: 'usr-test-01',
    name: 'Sheila Operadora',
    login: 'sheila',
    email: 'sheila.teste@gmail.com',
    role: 'balconista',
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
    createdAt: '2026-12-04T11:00:00.000Z',
    updatedAt: '2026-12-04T12:00:00.000Z',
    ...overrides,
  };
}

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`✅ PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`❌ FAIL: ${name}`);
    console.error(err);
  }
}

async function main() {
  console.log('=== Verificação Automatizada — Provisionamento Seguro de Usuários ===\n');

  // TESTE 1: Timeout no setDoc + documento confirmado no servidor com dados corretos
  await runTest('1. Timeout no setDoc + documento já gravado no servidor -> confirma sucesso sem regravar', async () => {
    const uid = 'uid-timeout-confirmed-001';
    const user = makeTestUser();
    let setCalls = 0;
    let getCalls = 0;
    let committedDoc: UserProfileDoc | undefined;

    const io: UserProfileDocIO = {
      async setDocMerge(_uid, payload) {
        setCalls += 1;
        // Simula gravação concluída no servidor, mas ack atrasado além do timeout
        committedDoc = { ...payload };
        await new Promise((resolve) => setTimeout(resolve, 120));
      },
      async getDocFromServer(_uid) {
        getCalls += 1;
        return { exists: !!committedDoc, data: committedDoc };
      },
    };

    const result = await writeAndVerifyUserProfileDoc({
      uid,
      user,
      canonicalEmail: 'sheila.teste@gmail.com',
      mode: 'new_account',
      expectedCompanyId: 'comp-matriz',
      io,
      writeTimeoutMs: 30,
      verifyTimeoutMs: 200,
    });

    assert.equal(result.uid, uid);
    assert.equal(result.action, 'confirmed_after_timeout');
    assert.equal(setCalls, 1, 'Não deve disparar segunda gravação');
    assert.equal(getCalls, 1, 'Deve executar exatamente 1 verificação pós-timeout');
    assert.equal(result.writesPerformed, 1);
    assert.equal(result.verificationsPerformed, 1);
  });

  // TESTE 2: Timeout no setDoc + documento ainda ausente no servidor -> estado inconclusivo seguro
  await runTest('2. Timeout no setDoc + documento ainda ausente -> TIMEOUT_INCONCLUSIVE sem regravar', async () => {
    const uid = 'uid-timeout-inconclusive-002';
    const user = makeTestUser();
    let setCalls = 0;
    let getCalls = 0;

    const io: UserProfileDocIO = {
      async setDocMerge() {
        setCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 120));
      },
      async getDocFromServer() {
        getCalls += 1;
        // Gravação original ainda em processamento no servidor
        return { exists: false };
      },
    };

    let caught: unknown;
    try {
      await writeAndVerifyUserProfileDoc({
        uid,
        user,
        canonicalEmail: 'sheila.teste@gmail.com',
        mode: 'new_account',
        expectedCompanyId: 'comp-matriz',
        io,
        writeTimeoutMs: 30,
        verifyTimeoutMs: 200,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof UserProvisioningError, 'Deve lançar UserProvisioningError');
    assert.equal(caught.code, 'TIMEOUT_INCONCLUSIVE');
    assert.equal(caught.uid, uid, 'Deve preservar o UID no erro para retentativa segura');
    assert.equal(caught.authEmail, 'sheila.teste@gmail.com');
    assert.equal(setCalls, 1, 'Não deve fazer sobrescrita precipitada');
    assert.equal(getCalls, 1, 'Deve consultar o servidor apenas uma vez');
  });

  // TESTE 3: Retentativa explícita após TIMEOUT_INCONCLUSIVE com mesmo UID -> 0 escritas quando gravação original concluiu
  await runTest('3. Retentativa explícita após TIMEOUT_INCONCLUSIVE (mesmo UID) -> 0 escritas se servidor já concluiu', async () => {
    const uid = 'uid-retry-after-inconclusive-003';
    const user = makeTestUser({ firebaseUid: uid });
    const serverDoc = makeServerDoc(uid);
    let setCalls = 0;
    let getCalls = 0;

    const io: UserProfileDocIO = {
      async setDocMerge() {
        setCalls += 1;
      },
      async getDocFromServer() {
        getCalls += 1;
        return { exists: true, data: serverDoc };
      },
    };

    const result = await writeAndVerifyUserProfileDoc({
      uid,
      user,
      canonicalEmail: 'sheila.teste@gmail.com',
      mode: 'reused_or_pending_uid',
      expectedCompanyId: 'comp-matriz',
      io,
    });

    assert.equal(result.uid, uid);
    assert.equal(result.action, 'already_synced');
    assert.equal(setCalls, 0, 'Não deve sobrescrever documento já íntegro');
    assert.equal(getCalls, 1);
    assert.equal(result.profile.createdAt, serverDoc.createdAt);
  });

  // TESTE 4: Divergência de e-mail (caso Sheila) -> bloqueia IDENTITY_MISMATCH sem atualizar e-mail automaticamente
  await runTest('4. Divergência de e-mail (caso Sheila) -> bloqueia IDENTITY_MISMATCH em todos os modos sem sobrescrever', async () => {
    const uid = 'uid-sheila-real-004';
    const existingDoc = makeServerDoc(uid, { email: 'sheila.original@gmail.com' });
    const userWithDifferentEmail = makeTestUser({ email: 'sheila.digitado@gmail.com', firebaseUid: uid });

    assert.equal(hasEmailIdentityMismatch(existingDoc, 'sheila.digitado@gmail.com').mismatch, true);

    for (const mode of ['reused_or_pending_uid', 'repair', 'update_existing'] as const) {
      let setCalls = 0;
      const io: UserProfileDocIO = {
        async setDocMerge() {
          setCalls += 1;
        },
        async getDocFromServer() {
          return { exists: true, data: existingDoc };
        },
      };

      let caught: unknown;
      try {
        await writeAndVerifyUserProfileDoc({
          uid,
          user: userWithDifferentEmail,
          canonicalEmail: 'sheila.digitado@gmail.com',
          mode,
          expectedCompanyId: 'comp-matriz',
          io,
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof UserProvisioningError, `Modo ${mode} deve lançar UserProvisioningError`);
      assert.equal(caught.code, 'IDENTITY_MISMATCH', `Modo ${mode} deve bloquear como IDENTITY_MISMATCH`);
      assert.equal(caught.existingDocEmail, 'sheila.original@gmail.com');
      assert.equal(setCalls, 0, `Modo ${mode} não pode gravar nem alterar e-mail automaticamente`);
    }
  });

  // TESTE 5: Conta existente vinculada a outra empresa/perfil -> bloqueio EXISTING_ACCOUNT_CONFLICT
  await runTest('5. auth/email-already-in-use com conta já vinculada a outra empresa -> bloqueia sem sobrescrever', async () => {
    const uid = 'uid-other-company-005';
    const existingDoc = makeServerDoc(uid, {
      companyId: 'comp-filial-02',
      defaultCompanyId: 'comp-filial-02',
      role: 'gerente',
    });
    const user = makeTestUser({ companyId: 'comp-matriz', defaultCompanyId: 'comp-matriz', role: 'balconista' });
    let setCalls = 0;

    const io: UserProfileDocIO = {
      async setDocMerge() {
        setCalls += 1;
      },
      async getDocFromServer() {
        return { exists: true, data: existingDoc };
      },
    };

    let caught: unknown;
    try {
      await writeAndVerifyUserProfileDoc({
        uid,
        user,
        canonicalEmail: 'sheila.teste@gmail.com',
        mode: 'reused_or_pending_uid',
        expectedCompanyId: 'comp-matriz',
        io,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof UserProvisioningError);
    assert.equal(caught.code, 'EXISTING_ACCOUNT_CONFLICT');
    assert.equal(setCalls, 0, 'Não pode sobrescrever conta já vinculada a outra empresa');
  });

  // TESTE 6: Conta pré-existente antiga no Auth (>10min) sem /users/{uid} -> bloqueio exigindo Reparar Vínculo
  await runTest('6. Conta pré-existente antiga no Auth (>10min) sem /users/{uid} -> bloqueia associação automática', async () => {
    const uid = 'uid-old-auth-account-006';
    const user = makeTestUser();
    const nowMs = Date.parse('2026-12-04T15:00:00.000Z');
    const oldCreationMs = nowMs - 2 * 60 * 60 * 1000; // 2 horas atrás
    let setCalls = 0;

    const io: UserProfileDocIO = {
      async setDocMerge() {
        setCalls += 1;
      },
      async getDocFromServer() {
        return { exists: false };
      },
    };

    let caught: unknown;
    try {
      await writeAndVerifyUserProfileDoc({
        uid,
        user,
        canonicalEmail: 'sheila.teste@gmail.com',
        mode: 'reused_or_pending_uid',
        expectedCompanyId: 'comp-matriz',
        accountCreationTimeMs: oldCreationMs,
        nowMs,
        io,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof UserProvisioningError);
    assert.equal(caught.code, 'EXISTING_ACCOUNT_CONFLICT');
    assert.equal(setCalls, 0, 'Não pode associar conta Auth antiga automaticamente');
  });

  // TESTE 7: Atualização/reparo legítimo preserva createdAt e não altera e-mail
  await runTest('7. Atualização legítima (mode update_existing) -> preserva createdAt e atualiza perfil', async () => {
    const uid = 'uid-legit-update-007';
    const originalCreatedAt = '2026-01-15T09:30:00.000Z';
    const existingDoc = makeServerDoc(uid, { role: 'balconista', createdAt: originalCreatedAt });
    const updatedUser = makeTestUser({ firebaseUid: uid, role: 'gerente' });
    const writtenPayloads: UserProfileDoc[] = [];

    const io: UserProfileDocIO = {
      async getDocFromServer() {
        return { exists: true, data: existingDoc };
      },
      async setDocMerge(_uid, payload) {
        writtenPayloads.push(payload);
      },
    };

    const result = await writeAndVerifyUserProfileDoc({
      uid,
      user: updatedUser,
      canonicalEmail: 'sheila.teste@gmail.com',
      mode: 'update_existing',
      expectedCompanyId: 'comp-matriz',
      io,
    });

    assert.equal(result.action, 'written');
    assert.equal(result.writesPerformed, 1);
    assert.equal(writtenPayloads.length, 1);
    const writtenPayload = writtenPayloads[0];
    assert.equal(writtenPayload.createdAt, originalCreatedAt, 'Deve preservar createdAt original');
    assert.equal(writtenPayload.role, 'gerente');
    assert.equal(writtenPayload.email, 'sheila.teste@gmail.com');
    assert.equal(matchesExpectedUserProfile(writtenPayload, result.profile), true);
  });

  // TESTE 8: Classificação precisa de PERMISSION_DENIED, QUOTA_EXCEEDED, UNAVAILABLE e WRITE_FAILED
  await runTest('8. Diferenciação precisa de erros reais (permission-denied, resource-exhausted, unavailable, write-failed)', async () => {
    const uid = 'uid-errors-008';
    const user = makeTestUser();

    // 8a. permission-denied -> falha imediata, 0 leituras pós-erro
    {
      let getCalls = 0;
      const io: UserProfileDocIO = {
        async setDocMerge() {
          const e: any = new Error('Missing or insufficient permissions.');
          e.code = 'permission-denied';
          throw e;
        },
        async getDocFromServer() {
          getCalls += 1;
          return { exists: false };
        },
      };
      await assert.rejects(
        () =>
          writeAndVerifyUserProfileDoc({
            uid,
            user,
            canonicalEmail: 'sheila.teste@gmail.com',
            mode: 'new_account',
            expectedCompanyId: 'comp-matriz',
            io,
          }),
        (err: any) => err instanceof UserProvisioningError && err.code === 'PERMISSION_DENIED'
      );
      assert.equal(getCalls, 0, 'Erro de permissão não deve ser mascarado por verificação pós-timeout');
    }

    // 8b. resource-exhausted -> QUOTA_EXCEEDED imediato
    {
      let getCalls = 0;
      const io: UserProfileDocIO = {
        async setDocMerge() {
          const e: any = new Error('Quota limit exceeded');
          e.code = 'resource-exhausted';
          throw e;
        },
        async getDocFromServer() {
          getCalls += 1;
          return { exists: false };
        },
      };
      await assert.rejects(
        () =>
          writeAndVerifyUserProfileDoc({
            uid,
            user,
            canonicalEmail: 'sheila.teste@gmail.com',
            mode: 'new_account',
            expectedCompanyId: 'comp-matriz',
            io,
          }),
        (err: any) => err instanceof UserProvisioningError && err.code === 'QUOTA_EXCEEDED'
      );
      assert.equal(getCalls, 0);
    }

    // 8c. unavailable -> verifica 1x e, ausente no servidor, classifica como UNAVAILABLE (não PERMISSION_DENIED)
    {
      let getCalls = 0;
      const io: UserProfileDocIO = {
        async setDocMerge() {
          const e: any = new Error('The service is currently unavailable');
          e.code = 'unavailable';
          throw e;
        },
        async getDocFromServer() {
          getCalls += 1;
          return { exists: false };
        },
      };
      await assert.rejects(
        () =>
          writeAndVerifyUserProfileDoc({
            uid,
            user,
            canonicalEmail: 'sheila.teste@gmail.com',
            mode: 'new_account',
            expectedCompanyId: 'comp-matriz',
            io,
          }),
        (err: any) => err instanceof UserProvisioningError && err.code === 'UNAVAILABLE'
      );
      assert.equal(getCalls, 1);
    }

    // 8d. invalid-argument -> WRITE_FAILED (não culpa regras de segurança)
    {
      const io: UserProfileDocIO = {
        async setDocMerge() {
          const e: any = new Error('Unsupported field value');
          e.code = 'invalid-argument';
          throw e;
        },
        async getDocFromServer() {
          return { exists: false };
        },
      };
      await assert.rejects(
        () =>
          writeAndVerifyUserProfileDoc({
            uid,
            user,
            canonicalEmail: 'sheila.teste@gmail.com',
            mode: 'new_account',
            expectedCompanyId: 'comp-matriz',
            io,
          }),
        (err: any) => err instanceof UserProvisioningError && err.code === 'WRITE_FAILED'
      );
    }
  });

  // TESTE 9: Pós-timeout encontra documento com dados divergentes -> não declara falso sucesso
  await runTest('9. Pós-timeout encontra documento com empresa/perfil divergente -> bloqueia sem falso sucesso', async () => {
    const uid = 'uid-timeout-mismatch-009';
    const user = makeTestUser({ role: 'gerente', companyId: 'comp-matriz', defaultCompanyId: 'comp-matriz' });

    const io: UserProfileDocIO = {
      async setDocMerge() {
        await new Promise((resolve) => setTimeout(resolve, 120));
      },
      async getDocFromServer() {
        return {
          exists: true,
          data: makeServerDoc(uid, { role: 'balconista', companyId: 'comp-filial-9', defaultCompanyId: 'comp-filial-9' }),
        };
      },
    };

    await assert.rejects(
      () =>
        writeAndVerifyUserProfileDoc({
          uid,
          user,
          canonicalEmail: 'sheila.teste@gmail.com',
          mode: 'new_account',
          expectedCompanyId: 'comp-matriz',
          io,
          writeTimeoutMs: 30,
          verifyTimeoutMs: 200,
        }),
      (err: any) => err instanceof UserProvisioningError && err.code === 'EXISTING_ACCOUNT_CONFLICT'
    );
  });

  // TESTE 10: Isolamento e encerramento completo da instância secundária de Firebase Authentication
  await runTest('10. Instância secundária Firebase Auth isola sessão principal e é encerrada (sucesso e erro)', async () => {
    const appsBefore = getApps().length;
    const primaryUserBefore = auth.currentUser;
    let secondaryAppNameDuringRun = '';

    const returned = await withIsolatedSecondaryAuth('verify-iso-ok', async (secondaryAuth) => {
      assert.notEqual(secondaryAuth, auth, 'Instância secundária deve ser distinta da principal');
      assert.notEqual(secondaryAuth.app, app, 'FirebaseApp secundário deve ser distinto do principal');
      assert.notEqual(secondaryAuth.app.name, '[DEFAULT]');
      secondaryAppNameDuringRun = secondaryAuth.app.name;
      assert.equal(getApps().length, appsBefore + 1, 'Deve existir exatamente 1 app secundário ativo durante a execução');
      assert.equal(auth.currentUser, primaryUserBefore, 'Sessão principal não pode ser alterada durante a execução');
      return 'isolated-ok';
    });

    assert.equal(returned, 'isolated-ok');
    assert.equal(getApps().length, appsBefore, 'App secundário deve ser removido após sucesso');
    assert.equal(
      getApps().some((a) => a.name === secondaryAppNameDuringRun),
      false,
      'App secundário não pode permanecer registrado em getApps()'
    );
    assert.equal(auth.currentUser, primaryUserBefore, 'Sessão principal deve permanecer intacta após encerramento');

    // Garante encerramento também quando a operação interna lança exceção
    let errAppName = '';
    await assert.rejects(
      () =>
        withIsolatedSecondaryAuth('verify-iso-err', async (secondaryAuth) => {
          errAppName = secondaryAuth.app.name;
          assert.equal(getApps().length, appsBefore + 1);
          throw new Error('simulated-auth-failure');
        }),
      /simulated-auth-failure/
    );
    assert.equal(getApps().length, appsBefore, 'App secundário deve ser removido mesmo após erro');
    assert.equal(getApps().some((a) => a.name === errAppName), false);
    assert.equal(auth.currentUser, primaryUserBefore);
  });

  console.log(`\n=== Resumo: ${passed} aprovado(s), ${failed} reprovado(s) ===`);
  if (failed > 0) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('Erro fatal na execução dos testes:', err);
  process.exit(1);
});
