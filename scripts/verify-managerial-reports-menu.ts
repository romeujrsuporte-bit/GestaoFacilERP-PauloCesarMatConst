/**
 * Verificação Automatizada — Reorganização do Menu "Relatórios Gerenciais"
 * (100% em memória, zero impacto no Firebase/Firestore de produção)
 */

import fs from 'node:fs';
import path from 'node:path';
import { Database } from '../src/services/db';
import { User } from '../src/types';

// Mock em memória de localStorage
const memStorage = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memStorage.set(k, String(v));
  },
  removeItem: (k: string) => {
    memStorage.delete(k);
  },
  clear: () => {
    memStorage.clear();
  },
};

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function readFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function run() {
  console.log('=== VERIFICAÇÃO: REORGANIZAÇÃO DO MENU RELATÓRIOS GERENCIAIS ===\n');

  const sidebarSrc = readFile('src/components/layout/Sidebar.tsx');
  const appSrc = readFile('src/App.tsx');
  const reportsViewSrc = readFile('src/components/reports/ReportsView.tsx');
  const settingsViewSrc = readFile('src/components/settings/SettingsView.tsx');
  const commandPaletteSrc = readFile('src/components/common/CommandPaletteModal.tsx');
  const leaveModalSrc = readFile('src/components/common/LeavePosWarningModal.tsx');

  // -------------------------------------------------------------------------
  // 1. ESTRUTURA, POSIÇÃO E PRESERVAÇÃO DE ACESSOS ORIGINAIS
  // -------------------------------------------------------------------------
  console.log('1) Estrutura, Ordem dos Menus e Preservação de Acessos Originais:');

  const idxEstoque = sidebarSrc.indexOf("id: 'estoque'");
  const idxProducao = sidebarSrc.indexOf("id: 'producao'");
  const idxExpedicao = sidebarSrc.indexOf("id: 'expedicao'");
  const idxPrecificacao = sidebarSrc.indexOf("id: 'precificacao'");
  const idxFinanceiro = sidebarSrc.indexOf("id: 'financeiro'");
  const idxRelatorios = sidebarSrc.indexOf("id: 'relatorios'");
  const idxModulosAdicionais = sidebarSrc.indexOf("id: 'modulos_adicionais'");
  const idxImportacao = sidebarSrc.indexOf("id: 'importacao'");
  const idxConfiguracoes = sidebarSrc.indexOf("id: 'configuracoes'");

  check(
    '1.1 Ordem hierárquica exata: Estoque -> Produção -> Expedição -> Precificação -> Financeiro -> Relatórios Gerenciais -> Módulos Adicionais -> Importação/Exportação -> Configurações',
    idxEstoque > 0 &&
      idxEstoque < idxProducao &&
      idxProducao < idxExpedicao &&
      idxExpedicao < idxPrecificacao &&
      idxPrecificacao < idxFinanceiro &&
      idxFinanceiro < idxRelatorios &&
      idxRelatorios < idxModulosAdicionais &&
      idxModulosAdicionais < idxImportacao &&
      idxImportacao < idxConfiguracoes
  );

  const relatoriosBlock = sidebarSrc.slice(idxRelatorios, idxModulosAdicionais);
  const idxSubSales = relatoriosBlock.indexOf("id: 'reports_sales', label: 'Vendas & Canais'");
  const idxSubBonif = relatoriosBlock.indexOf("id: 'reports_bonifications', label: 'Bonificações'");
  const idxSubStock = relatoriosBlock.indexOf("id: 'reports_stock', label: 'Estoque Crítico'");
  const idxSubProd = relatoriosBlock.indexOf("id: 'reports_production', label: 'Produção Realizada'");
  const idxSubDre = relatoriosBlock.indexOf("id: 'reports_dre_gerencial', label: 'DRE Gerencial'");
  const idxSubRes = relatoriosBlock.indexOf("id: 'managerial_result_analysis', label: 'Resultado e Despesas Fixas'");

  check(
    '1.2 Seção principal usa id="relatorios" com label="Relatórios Gerenciais" e sem submenu intermediário repetido',
    relatoriosBlock.includes("id: 'relatorios'") &&
      relatoriosBlock.includes("label: 'Relatórios Gerenciais'") &&
      !relatoriosBlock.includes("id: 'reports', label: 'Relatórios Gerenciais'")
  );

  check(
    '1.3 Seis submenus diretos na ordem exata solicitada',
    idxSubSales > 0 &&
      idxSubSales < idxSubBonif &&
      idxSubBonif < idxSubStock &&
      idxSubStock < idxSubProd &&
      idxSubProd < idxSubDre &&
      idxSubDre < idxSubRes
  );

  const vendasBlock = sidebarSrc.slice(sidebarSrc.indexOf("id: 'vendas'"), sidebarSrc.indexOf("id: 'cadastros'"));
  const expedicaoBlock = sidebarSrc.slice(idxExpedicao, idxPrecificacao);
  const financeiroBlock = sidebarSrc.slice(idxFinanceiro, idxRelatorios);

  check(
    '1.4 Acessos originais integralmente preservados em Vendas, Expedição e Financeiro (incluindo DRE Gerencial no Financeiro)',
    vendasBlock.includes("id: 'sales_reports', label: 'Relatórios'") &&
      expedicaoBlock.includes("id: 'expedition_reports', label: 'Relatórios de Entrega'") &&
      financeiroBlock.includes("id: 'dre_gerencial', label: 'DRE Gerencial'") &&
      financeiroBlock.includes("id: 'financial_reports', label: 'Relatórios'")
  );

  check(
    '1.5 Reutilização integral dos componentes existentes em App.tsx e modo standalone sem duplicidade em ReportsView.tsx',
    appSrc.includes("case 'reports_sales':") &&
      appSrc.includes('<ReportsView initialTab="vendas" standalone />') &&
      appSrc.includes("case 'reports_bonifications':") &&
      appSrc.includes('<ReportsView initialTab="bonificacoes" standalone />') &&
      appSrc.includes("case 'reports_stock':") &&
      appSrc.includes('<ReportsView initialTab="estoque" standalone />') &&
      appSrc.includes("case 'reports_production':") &&
      appSrc.includes('<ReportsView initialTab="producao" standalone />') &&
      appSrc.includes("case 'reports_dre_gerencial':") &&
      appSrc.includes('<FinancialView initialSubTab="dre_gerencial" />') &&
      reportsViewSrc.includes('standalone = false') &&
      reportsViewSrc.includes("{!standalone && reportTab === 'resultado_despesas_fixas' && isGeneralAdmin && (")
  );

  check(
    '1.6 Catálogo de Menus do Sistema, CommandPalette e LeavePosWarningModal alinhados com "Relatórios Gerenciais"',
    settingsViewSrc.includes("id: 'relatorios',\n    label: 'Relatórios Gerenciais'") &&
      commandPaletteSrc.includes("category: 'Relatórios Gerenciais'") &&
      leaveModalSrc.includes("case 'reports_sales':") &&
      leaveModalSrc.includes("return 'Relatórios Gerenciais';")
  );

  // -------------------------------------------------------------------------
  // 2. PERMISSÕES INDIVIDUAIS, ALLOWED/HIDDEN E PROTEÇÃO DE ROTAS
  // -------------------------------------------------------------------------
  console.log('\n2) Permissões Individuais, hiddenSections/hiddenSubItems e Rotas Diretas:');

  const state = Database.getState();
  const adminUser = state.users.find((u) => u.role === 'admin')!;

  const gerenteComReportsSemDre: User = {
    id: 'usr-ger-test',
    name: 'Gerente Teste',
    login: 'ger_test',
    email: 'ger@teste.com',
    role: 'gerente',
    companyId: 'comp-matriz',
    status: 'ativo',
    permissions: {
      canViewCosts: true,
      canEditProducts: true,
      canDeleteRecords: false,
      canCancelSales: true,
      canAuthorizeDiscount: true,
      maxDiscountPercent: 15,
      canAccessFinancial: true,
      canAccessProduction: true,
      canAccessPurchases: true,
      canManageUsers: false,
      canAdjustStock: true,
      canCloseCashRegister: true,
      allowedMenuSections: ['inicio', 'vendas', 'financeiro', 'relatorios'],
      allowedSubItems: ['dashboard', 'pos', 'cash_flow', 'reports'],
    },
  };

  const financeiroComDre: User = {
    ...gerenteComReportsSemDre,
    id: 'usr-fin-dre',
    name: 'Financeiro com DRE',
    login: 'fin_dre',
    role: 'financeiro',
    permissions: {
      ...gerenteComReportsSemDre.permissions,
      canAccessFinancial: true,
      allowedMenuSections: ['inicio', 'financeiro', 'relatorios'],
      allowedSubItems: ['dashboard', 'cash_flow', 'dre_gerencial', 'reports'],
    },
  };

  const usuarioComDreSemPermFinanceira: User = {
    ...gerenteComReportsSemDre,
    id: 'usr-no-fin',
    name: 'Sem Acesso Financeiro',
    login: 'no_fin',
    role: 'gerente',
    permissions: {
      ...gerenteComReportsSemDre.permissions,
      canAccessFinancial: false,
      allowedMenuSections: ['inicio', 'relatorios'],
      allowedSubItems: ['reports', 'dre_gerencial'],
    },
  };

  const usuarioComFinanceiroDreSemSecaoRelatorios: User = {
    ...gerenteComReportsSemDre,
    id: 'usr-fin-only',
    name: 'Somente Financeiro',
    login: 'fin_only',
    role: 'financeiro',
    permissions: {
      ...gerenteComReportsSemDre.permissions,
      canAccessFinancial: true,
      allowedMenuSections: ['inicio', 'financeiro'], // SEM 'relatorios'!
      allowedSubItems: ['cash_flow', 'dre_gerencial', 'reports'],
    },
  };

  const balconista: User = {
    ...gerenteComReportsSemDre,
    id: 'usr-balc-test',
    name: 'Balconista',
    login: 'balc_test',
    role: 'balconista',
    permissions: {
      ...gerenteComReportsSemDre.permissions,
      canAccessFinancial: false,
      allowedMenuSections: ['inicio', 'vendas', 'cadastros'],
      allowedSubItems: ['pos', 'orders', 'products'],
    },
  };

  check(
    '2.1 Administrador Geral possui acesso completo aos 6 submenus (incluindo Resultado e Despesas Fixas)',
    Database.isMenuSectionAllowedForUser('relatorios', adminUser) === true &&
      Database.isSubItemAllowedForUser('reports_sales', adminUser) === true &&
      Database.isSubItemAllowedForUser('reports_bonifications', adminUser) === true &&
      Database.isSubItemAllowedForUser('reports_stock', adminUser) === true &&
      Database.isSubItemAllowedForUser('reports_production', adminUser) === true &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', adminUser) === true &&
      Database.isSubItemAllowedForUser('managerial_result_analysis', adminUser) === true
  );

  check(
    '2.2 Gerente autorizado em "reports" (sem "dre_gerencial") acessa os 4 relatórios + rota legada, mas é BLOQUEADO em DRE e Resultado/Despesas Fixas',
    Database.isMenuSectionAllowedForUser('relatorios', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports_sales', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports_bonifications', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports_stock', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports_production', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports', gerenteComReportsSemDre) === true &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', gerenteComReportsSemDre) === false &&
      Database.isSubItemAllowedForUser('dre_gerencial', gerenteComReportsSemDre) === false &&
      Database.isSubItemAllowedForUser('managerial_result_analysis', gerenteComReportsSemDre) === false
  );

  check(
    '2.3 Financeiro autorizado em "reports" + "dre_gerencial" + canAccessFinancial acessa os 5 relatórios, mas segue BLOQUEADO em Resultado e Despesas Fixas',
    Database.isSubItemAllowedForUser('reports_sales', financeiroComDre) === true &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', financeiroComDre) === true &&
      Database.isSubItemAllowedForUser('dre_gerencial', financeiroComDre) === true &&
      Database.isSubItemAllowedForUser('managerial_result_analysis', financeiroComDre) === false
  );

  check(
    '2.4 Usuário SEM canAccessFinancial é BLOQUEADO em DRE Gerencial (tanto no Financeiro quanto no atalho em Relatórios Gerenciais)',
    Database.isSubItemAllowedForUser('dre_gerencial', usuarioComDreSemPermFinanceira) === false &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', usuarioComDreSemPermFinanceira) === false &&
      Database.isSubItemAllowedForUser('reports_sales', usuarioComDreSemPermFinanceira) === true
  );

  check(
    '2.5 Usuário SEM "relatorios" em allowedMenuSections é BLOQUEADO em Relatórios Gerenciais e rota legada "reports", mantendo DRE no Financeiro',
    Database.isMenuSectionAllowedForUser('relatorios', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports_sales', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports_bonifications', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports_stock', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports_production', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', usuarioComFinanceiroDreSemSecaoRelatorios) === false &&
      Database.isSubItemAllowedForUser('dre_gerencial', usuarioComFinanceiroDreSemSecaoRelatorios) === true
  );

  check(
    '2.6 Balconista é 100% bloqueado na seção "relatorios", nos 6 submenus e na rota legada "reports"',
    Database.isMenuSectionAllowedForUser('relatorios', balconista) === false &&
      Database.isSubItemAllowedForUser('reports', balconista) === false &&
      Database.isSubItemAllowedForUser('reports_sales', balconista) === false &&
      Database.isSubItemAllowedForUser('reports_bonifications', balconista) === false &&
      Database.isSubItemAllowedForUser('reports_stock', balconista) === false &&
      Database.isSubItemAllowedForUser('reports_production', balconista) === false &&
      Database.isSubItemAllowedForUser('reports_dre_gerencial', balconista) === false &&
      Database.isSubItemAllowedForUser('managerial_result_analysis', balconista) === false
  );

  // hiddenSections e hiddenSubItems (Menus do Sistema)
  Database.setSidebarMenuConfig({ hiddenSections: ['relatorios'], hiddenSubItems: [] });
  check(
    '2.7 hiddenSections=["relatorios"] oculta todos os 6 submenus e a rota legada "reports"',
    Database.isManagerialReportSubItemHiddenByConfig('reports') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_sales') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_bonifications') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_stock') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_production') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_dre_gerencial') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('managerial_result_analysis') === true
  );

  Database.setSidebarMenuConfig({ hiddenSections: [], hiddenSubItems: ['reports'] });
  check(
    '2.8 hiddenSubItems=["reports"] oculta os 4 submenus herdados e rota legada "reports", sem ocultar DRE ou Resultado/Despesas Fixas',
    Database.isManagerialReportSubItemHiddenByConfig('reports') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_sales') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_bonifications') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_stock') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_production') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_dre_gerencial') === false &&
      Database.isManagerialReportSubItemHiddenByConfig('managerial_result_analysis') === false
  );

  Database.setSidebarMenuConfig({ hiddenSections: [], hiddenSubItems: ['dre_gerencial'] });
  check(
    '2.9 hiddenSubItems=["dre_gerencial"] oculta o atalho "reports_dre_gerencial" sem afetar os demais relatórios',
    Database.isManagerialReportSubItemHiddenByConfig('reports_dre_gerencial') === true &&
      Database.isManagerialReportSubItemHiddenByConfig('reports_sales') === false &&
      Database.isManagerialReportSubItemHiddenByConfig('managerial_result_analysis') === false
  );

  Database.resetSidebarMenuConfig();

  console.log(`\n=== RESULTADO FINAL: ${passed} PASS / ${failed} FAIL ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

run();
