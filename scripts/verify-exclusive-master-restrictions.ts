import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Database, SystemCleanupOptions } from '../src/services/db.ts';
import { isExclusiveMasterAdminSession, MASTER_ADMIN_EMAIL } from '../src/services/firebase.ts';

function createStorageMock() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
  };
}

const ALL_CLEANUP_FALSE: SystemCleanupOptions = {
  clients: true,
  suppliers: false,
  productsStock: false,
  productionOrders: false,
  salesHistory: false,
  cargoManifests: false,
  deliveryRoutes: false,
  deliveryDrivers: false,
  deliveryVehicles: false,
  marketAreas: false,
  neighborhoods: false,
  cities: false,
  cashFlow: false,
  accountsPayable: false,
  posCashControl: false,
  auditLogs: false,
  usersSellers: false,
  companiesBranches: false,
};

async function run() {
  (globalThis as any).localStorage = createStorageMock();
  Database.load();

  const state = Database.getState();
  const masterUser = state.users.find(
    (u) => (u.email || '').toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase()
  );
  assert(masterUser, 'Usuário master romeujr.suporte@gmail.com deve existir');

  // Cria um segundo usuário com perfil ADMIN (administrador geral da empresa, mas NÃO romeujr.suporte@gmail.com)
  const otherAdminId = 'usr-other-admin-test';
  state.users.push({
    id: otherAdminId,
    name: 'Administrador Cliente',
    login: 'admin_cliente',
    email: 'admin.cliente@empresa.com.br',
    role: 'admin',
    companyId: state.companies[0]?.id || 'comp-matriz',
    status: 'ativo',
    permissions: {
      ...masterUser.permissions,
      allowedMenuSections: ['inicio', 'importacao', 'configuracoes'],
      allowedSubItems: ['dashboard', 'excel_tools', 'settings_cleanup', 'settings'],
    },
  });

  // 1. Mesmo tentando conceder via updateUserPermissions, o sistema remove importacao/excel_tools/settings_cleanup de quem não é Master
  const permUpdate = Database.updateUserPermissions(
    otherAdminId,
    {
      allowedMenuSections: ['inicio', 'importacao', 'configuracoes'],
      allowedSubItems: ['dashboard', 'excel_tools', 'settings_cleanup', 'settings'],
    },
    masterUser.id
  );
  assert.equal(permUpdate.success, true);
  const updatedOtherAdmin = state.users.find((u) => u.id === otherAdminId)!;
  assert(
    !updatedOtherAdmin.permissions.allowedMenuSections?.includes('importacao'),
    'updateUserPermissions deve remover importacao de outro admin'
  );
  assert(
    !updatedOtherAdmin.permissions.allowedSubItems?.includes('excel_tools'),
    'updateUserPermissions deve remover excel_tools de outro admin'
  );
  assert(
    !updatedOtherAdmin.permissions.allowedSubItems?.includes('settings_cleanup'),
    'updateUserPermissions deve remover settings_cleanup de outro admin'
  );

  // 2. Autentica como o outro ADMIN e verifica bloqueio absoluto
  state.currentUserId = otherAdminId;
  assert.equal(Database.isAdmin(), true, 'Outro admin tem perfil admin');
  assert.equal(Database.isMasterAdmin(), false, 'Outro admin NÃO é master admin');
  assert.equal(
    isExclusiveMasterAdminSession(Database.getCurrentUser()),
    false,
    'isExclusiveMasterAdminSession deve retornar false para outro admin'
  );
  assert.equal(
    Database.isMenuSectionAllowedForCurrentUser('importacao'),
    false,
    'Outro admin NÃO pode acessar seção importacao'
  );
  assert.equal(
    Database.isSubItemAllowedForCurrentUser('excel_tools'),
    false,
    'Outro admin NÃO pode acessar excel_tools'
  );
  assert.equal(
    Database.isSubItemAllowedForCurrentUser('settings_cleanup'),
    false,
    'Outro admin NÃO pode acessar settings_cleanup'
  );

  // 3. Tentativa direta de chamar Database.executeSystemCleanup por outro admin deve falhar sem apagar nada
  state.customers.push({
    id: 'cust-protected-1',
    name: 'Cliente Protegido',
    personType: 'PF',
    cpfCnpj: '',
    phone: '',
    email: '',
    address: { street: '', number: '', neighborhood: '', city: '', state: '', zip: '' },
    creditLimit: 0,
    status: 'ativo',
    createdAt: new Date().toISOString(),
  } as any);
  const countBefore = state.customers.length;
  const cleanupAttempt = Database.executeSystemCleanup(ALL_CLEANUP_FALSE);
  assert.equal(cleanupAttempt.success, false, 'Outro admin NÃO pode executar executeSystemCleanup');
  assert.equal(state.customers.length, countBefore, 'Nenhum cliente pode ser apagado por outro admin');

  // 4. Verifica que romeujr.suporte@gmail.com mantém acesso completo
  state.currentUserId = masterUser.id;
  assert.equal(Database.isMasterAdmin(), true);
  assert.equal(isExclusiveMasterAdminSession(Database.getCurrentUser()), true);
  assert.equal(Database.isMenuSectionAllowedForCurrentUser('importacao'), true);
  assert.equal(Database.isSubItemAllowedForCurrentUser('excel_tools'), true);
  assert.equal(Database.isSubItemAllowedForCurrentUser('settings_cleanup'), true);

  // 5. Verificação estática de todos os pontos de entrada da UI
  const guardedFiles = [
    'src/components/layout/Sidebar.tsx',
    'src/components/settings/SettingsView.tsx',
    'src/components/settings/DataCleanupView.tsx',
    'src/components/excel/ExcelToolsView.tsx',
    'src/components/common/CommandPaletteModal.tsx',
    'src/components/dashboard/DashboardView.tsx',
    'src/App.tsx',
  ];

  for (const relPath of guardedFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert(
      content.includes('useExclusiveMasterAdmin'),
      `${relPath} deve utilizar o hook useExclusiveMasterAdmin`
    );
  }

  console.log('✅ TODOS OS TESTES DE RESTRIÇÃO EXCLUSIVA (EXCEL + LIMPEZA DE DADOS) PASSARAM!');
}

run().catch((err) => {
  console.error('❌ FALHA NOS TESTES DE RESTRIÇÃO EXCLUSIVA:', err);
  process.exit(1);
});
