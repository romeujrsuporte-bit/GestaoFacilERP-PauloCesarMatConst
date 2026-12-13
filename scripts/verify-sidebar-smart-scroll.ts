/**
 * Testes automatizados — Rolagem Automática Inteligente do Menu Lateral (Sidebar)
 *
 * IMPORTANTE: Executa 100% em memória/local (ZERO alterações em dados ou Firebase).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeSmartSidebarScrollTarget,
  measureRelativeGroupBounds,
  scrollElementVertically,
} from '../src/utils/sidebarScroll';

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

console.log('=== VERIFICAÇÃO: ROLAGEM AUTOMÁTICA INTELIGENTE DO MENU LATERAL ===');

console.log('\n1) Conversão de coordenadas getBoundingClientRect() com scrollTop:');

check('1.1 Converte corretamente com scrollTop = 0 e cabeçalho desktop fixo (containerRect.top = 64)', () => {
  const bounds = measureRelativeGroupBounds(
    { top: 64, bottom: 664, height: 600 },
    { top: 564, bottom: 764, height: 200 },
    0
  );
  assert.equal(bounds.groupTop, 500);
  assert.equal(bounds.groupBottom, 700);
  assert.equal(bounds.groupHeight, 200);
});

check('1.2 Converte corretamente com contêiner já rolado (scrollTop = 180) no desktop', () => {
  const bounds = measureRelativeGroupBounds(
    { top: 64, bottom: 664, height: 600 },
    { top: 464, bottom: 694, height: 230 },
    180
  );
  assert.equal(bounds.groupTop, 580);
  assert.equal(bounds.groupBottom, 810);
  assert.equal(bounds.groupHeight, 230);
});

check('1.3 Converte corretamente no drawer mobile (containerRect.top = 0, scrollTop = 120)', () => {
  const bounds = measureRelativeGroupBounds(
    { top: 0, bottom: 520, height: 520 },
    { top: 380, bottom: 560, height: 180 },
    120
  );
  assert.equal(bounds.groupTop, 500);
  assert.equal(bounds.groupBottom, 680);
  assert.equal(bounds.groupHeight, 180);
});

console.log('\n2) Inteligência no posicionamento e invariantes de visibilidade:');

check('2.1 Menu superior já totalmente visível retorna null (zero rolagem desnecessária)', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 0,
    clientHeight: 600,
    scrollHeight: 950,
    groupTop: 48,
    groupBottom: 240,
    groupHeight: 192,
  });
  assert.equal(target, null);
});

check('2.2 Menu inferior com submenus parcialmente fora da dobra rola o mínimo necessário exibindo título e todos os submenus', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 0,
    clientHeight: 600,
    scrollHeight: 950,
    groupTop: 520,
    groupBottom: 720,
    groupHeight: 200,
  });
  // Esperado: groupBottom (720) - clientHeight (600) + bottomMargin (12) = 132
  assert.equal(target, 132);
  // Garante título visível (target <= groupTop - 12) e último submenu visível (target + clientHeight >= groupBottom + 12)
  assert.ok(target! <= 520 - 12, 'Título do menu deve permanecer visível');
  assert.ok(target! + 600 >= 720 + 12, 'Todos os submenus devem ficar visíveis');
});

check('2.3 Menu no final da barra (ex.: Configurações) respeita limite máximo maxScrollTop sem ultrapassar', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 100,
    clientHeight: 600,
    scrollHeight: 820,
    groupTop: 620,
    groupBottom: 816,
    groupHeight: 196,
  });
  // maxScrollTop = 820 - 600 = 220; bottomAligned = 816 - 600 + 12 = 228 -> clamped em 220
  assert.equal(target, 220);
  assert.ok(target! <= 620 - 12, 'Título do último menu continua visível');
});

check('2.4 Menu com muitos submenus maior que a altura disponível (ex.: Financeiro em notebook pequeno/mobile) alinha título no topo', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 50,
    clientHeight: 340,
    scrollHeight: 1200,
    groupTop: 310,
    groupBottom: 750,
    groupHeight: 440,
  });
  // groupHeight (440) + 24 > clientHeight (340) => ancora título no topo: 310 - 12 = 298
  assert.equal(target, 298);
  assert.ok(target! <= 310 - 12, 'Título e primeiros submenus devem ter prioridade máxima');
});

check('2.5 Menu com título parcialmente cortado acima do topo rola para cima o mínimo necessário', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 220,
    clientHeight: 600,
    scrollHeight: 1000,
    groupTop: 200,
    groupBottom: 380,
    groupHeight: 180,
  });
  // groupTop (200) < visibleTop + 12 (232) => 200 - 12 = 188
  assert.equal(target, 188);
});

check('2.6 Contêiner sem overflow (scrollHeight <= clientHeight) retorna null', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 0,
    clientHeight: 700,
    scrollHeight: 680,
    groupTop: 400,
    groupBottom: 600,
    groupHeight: 200,
  });
  assert.equal(target, null);
});

check('2.7 Micro-deslocamento (< 2px) retorna null evitando tremulação visual', () => {
  const target = computeSmartSidebarScrollTarget({
    currentScrollTop: 131,
    clientHeight: 600,
    scrollHeight: 950,
    groupTop: 520,
    groupBottom: 720,
    groupHeight: 200,
  });
  // bottomAligned = 132, diff = 1px < 2px => null
  assert.equal(target, null);
});

console.log('\n3) Comportamento da rolagem suave, acessibilidade e contrato em Sidebar.tsx:');

check('3.1 scrollElementVertically usa behavior="smooth" por padrão e fallback seguro quando scrollTo não existe', () => {
  let received: ScrollToOptions | null = null;
  scrollElementVertically(
    {
      scrollTop: 0,
      scrollTo: (opts: ScrollToOptions) => {
        received = opts;
      },
    },
    180
  );
  assert.deepEqual(received, { top: 180, behavior: 'smooth' });

  const fallbackEl = { scrollTop: 0 };
  scrollElementVertically(fallbackEl, 210);
  assert.equal(fallbackEl.scrollTop, 210);
});

check('3.2 scrollElementVertically respeita prefers-reduced-motion: reduce (usa behavior="auto")', () => {
  const prevWindow = (globalThis as any).window;
  try {
    (globalThis as any).window = {
      matchMedia: (q: string) => ({ matches: q.includes('prefers-reduced-motion') }),
    };
    let received: ScrollToOptions | null = null;
    scrollElementVertically(
      {
        scrollTop: 0,
        scrollTo: (opts: ScrollToOptions) => {
          received = opts;
        },
      },
      150
    );
    assert.deepEqual(received, { top: 150, behavior: 'auto' });
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = prevWindow;
    }
  }
});

check('3.3 Sidebar.tsx integra refs, disparo exclusivo na expansão, cancelamento manual e compatibilidade mobile', () => {
  const sidebarSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/Sidebar.tsx'),
    'utf-8'
  );
  assert.ok(sidebarSrc.includes('scrollContainerRef'), 'Deve referenciar o contêiner overflow-y-auto');
  assert.ok(sidebarSrc.includes('sectionRefs'), 'Deve referenciar cada bloco de menu');
  assert.ok(
    sidebarSrc.includes('lastExpandedSectionRef.current = willOpen ? sectionKey : null'),
    'Deve agendar rolagem apenas na expansão (false -> true), nunca ao recolher'
  );
  assert.ok(
    sidebarSrc.includes('measureRelativeGroupBounds') &&
      sidebarSrc.includes('computeSmartSidebarScrollTarget') &&
      sidebarSrc.includes('scrollElementVertically'),
    'Deve utilizar o utilitário sidebarScroll.ts'
  );
  assert.ok(
    sidebarSrc.includes("addEventListener('wheel', handleManualInteraction, { passive: true })") &&
      sidebarSrc.includes("addEventListener('touchstart', handleManualInteraction, { passive: true })") &&
      sidebarSrc.includes("addEventListener('pointerdown', handleManualInteraction, { passive: true })"),
    'Deve cancelar rolagem pendente em interação manual (desktop e mobile) sem bloquear eventos futuros'
  );
  assert.ok(
    sidebarSrc.includes("removeEventListener('wheel', handleManualInteraction)") &&
      sidebarSrc.includes("removeEventListener('touchstart', handleManualInteraction)") &&
      sidebarSrc.includes("removeEventListener('pointerdown', handleManualInteraction)"),
    'Deve remover listeners temporários após o ciclo ou no cleanup'
  );
  assert.ok(
    !sidebarSrc.includes('if (isMinimized) return'),
    'Não deve usar trava artificial de isMinimized que possa interferir na versão mobile'
  );
});

console.log(`\n=== RESULTADO FINAL: ${passed} PASS / ${failed} FAIL ===`);
if (failed > 0) {
  process.exit(1);
}
