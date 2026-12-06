import { jsPDF } from 'jspdf';
import { Company, Customer, Order, OrderItem } from '../types';
import { Database } from './db';
import { formatCurrency, formatQuantity } from './pricingEngine';
import { isBonusOrder, getOrderReferenceTotal } from '../utils/orderUtils';

export interface PrintableOrderItem extends OrderItem {
  printedUnitPrice: number;
  printedTotal: number;
  printedGross: number;
  printedDiscountValue: number;
}

export interface OrderPdfShareResult {
  method: 'native_share' | 'download_and_whatsapp' | 'cancelled';
  fileName: string;
}

/**
 * Calcula itens e subtotal comerciais seguindo a mesma regra do Comprovante A4:
 * - Acréscimo (por item ou geral) é incorporado silenciosamente ao preço unitário/subtotal.
 * - Desconto permanece visível quando aplicado.
 */
export function computePrintableOrderData(order: Order): {
  printableItems: PrintableOrderItem[];
  printableSubtotal: number;
} {
  const isBonus = isBonusOrder(order);
  const rawItems = order.items || [];

  const baseEntries = rawItems.map((item) => {
    const qty = item.quantity > 0 ? item.quantity : 1;
    const discVal = isBonus ? 0 : Math.max(0, item.discountValue || 0);
    const baseNet = Math.max(0, item.totalPrice ?? qty * item.unitPrice - discVal);
    const baseGross =
      item.additionValue && item.additionValue > 0
        ? baseNet + discVal
        : Math.round(qty * item.unitPrice * 100) / 100;

    return {
      item,
      qty,
      discVal,
      baseGross,
      baseNet,
    };
  });

  const sumBaseNet = baseEntries.reduce((s, e) => s + e.baseNet, 0);
  const sumBaseGross = baseEntries.reduce((s, e) => s + e.baseGross, 0);
  const itemDiscountsSum = baseEntries.reduce((s, e) => s + e.discVal, 0);
  const globalDiscount = isBonus ? 0 : Math.max(0, (order.discountTotal || 0) - itemDiscountsSum);
  const freightVal = isBonus ? 0 : Math.max(0, Number((order as any).freightTotal || 0));
  const extraGlobalAddition = isBonus
    ? 0
    : Math.max(0, Math.round((order.total - (sumBaseNet - globalDiscount + freightVal)) * 100) / 100);

  let distributedExtra = 0;
  const computed: PrintableOrderItem[] = baseEntries.map((entry, idx) => {
    let itemExtraAdd = 0;
    if (extraGlobalAddition > 0.005 && sumBaseGross > 0) {
      if (idx === baseEntries.length - 1) {
        itemExtraAdd = Math.max(0, Math.round((extraGlobalAddition - distributedExtra) * 100) / 100);
      } else {
        itemExtraAdd = Math.round(extraGlobalAddition * (entry.baseGross / sumBaseGross) * 100) / 100;
        distributedExtra = Math.round((distributedExtra + itemExtraAdd) * 100) / 100;
      }
    }

    const printedGross = Math.round((entry.baseGross + itemExtraAdd) * 100) / 100;
    const printedTotal = Math.round((entry.baseNet + itemExtraAdd) * 100) / 100;
    const printedUnitPrice = entry.qty > 0 ? printedGross / entry.qty : entry.item.unitPrice;

    return {
      ...entry.item,
      printedUnitPrice,
      printedTotal,
      printedGross,
      printedDiscountValue: entry.discVal,
    };
  });

  const computedSubtotal = Math.round(computed.reduce((s, it) => s + it.printedGross, 0) * 100) / 100;
  return {
    printableItems: computed,
    printableSubtotal: computedSubtotal > 0 ? computedSubtotal : order.subtotal,
  };
}

function formatPaymentMethodLabel(order: Order): string {
  const isBonus = isBonusOrder(order);
  const method = (order.paymentMethod || '').toLowerCase();
  if (isBonus || method === 'bonificacao') {
    return 'Bonificação (Sem Cobrança)';
  }
  switch (method) {
    case 'pix':
      return 'Pix';
    case 'dinheiro':
      return 'Dinheiro';
    case 'cartao_debito':
      return 'Cartão de Débito';
    case 'cartao_credito':
      return 'Cartão de Crédito';
    case 'boleto':
      return 'Boleto Bancário';
    case 'crediario':
      return 'Crediário Próprio';
    case 'multiplo':
      return 'Pagamento Múltiplo';
    default:
      return (order.paymentMethod || 'Não informado').replace(/_/g, ' ');
  }
}

function formatPaymentTermLabel(order: Order): string {
  if (isBonusOrder(order)) {
    return 'Sem Cobrança Financeira';
  }
  let rawTerm = order.paymentTerm || '';
  if (!rawTerm && order.notes) {
    const match = order.notes.match(/(?:Prazo de Pagamento|Prazo|Condi[çc][ãa]o)\s*:\s*([^|)\]]+)/i);
    if (match && match[1]) {
      rawTerm = match[1].trim();
    }
  }

  let label = '';
  if (rawTerm.trim()) {
    const resolved = Database.resolvePaymentTermInfo(rawTerm, order.installmentsCount || 1);
    label = resolved.label;
  } else if (order.installmentsCount > 1) {
    label = `${order.installmentsCount}x Parcelado`;
  } else if (order.paymentMethod === 'boleto' || order.paymentMethod === 'crediario') {
    label = 'A Prazo';
  } else {
    label = 'À Vista';
  }

  if (order.installmentsCount > 1 && !/\d+\s*x/i.test(label)) {
    label = `${label} (${order.installmentsCount}x)`;
  }
  return label;
}

function sanitizeFileNamePart(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

export function buildOrderPdfFileName(order: Order): string {
  const prefix = isBonusOrder(order)
    ? 'Bonificacao'
    : order.type === 'orcamento'
    ? 'Orcamento'
    : 'Pedido';
  const numPart = sanitizeFileNamePart(order.number || order.id || '0000');
  const custPart = sanitizeFileNamePart((order.customerName || '').slice(0, 28));
  return custPart ? `${prefix}_${numPart}_${custPart}.pdf` : `${prefix}_${numPart}.pdf`;
}

function formatBrazilWhatsAppPhone(raw?: string): string {
  const digits = (raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('55') && digits.length >= 12) return digits;
  return `55${digits}`;
}

async function loadImageAsDataUrl(url?: string): Promise<{ dataUrl: string; format: 'PNG' | 'JPEG' } | null> {
  if (!url || typeof window === 'undefined') return null;

  // Já é data URI PNG/JPEG
  if (url.startsWith('data:image/png')) {
    return { dataUrl: url, format: 'PNG' };
  }
  if (url.startsWith('data:image/jpeg') || url.startsWith('data:image/jpg')) {
    return { dataUrl: url, format: 'JPEG' };
  }

  // Converte data:image/webp, svg ou URL externa em PNG via Canvas com timeout curto (1.5s)
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (val: { dataUrl: string; format: 'PNG' | 'JPEG' } | null) => {
      if (done) return;
      done = true;
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), 1500);
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      clearTimeout(timer);
      try {
        const maxSide = 220;
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 120) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || 120) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return finish(null);
        ctx.drawImage(img, 0, 0, w, h);
        const pngData = canvas.toDataURL('image/png');
        finish({ dataUrl: pngData, format: 'PNG' });
      } catch {
        finish(null);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    img.src = url;
  });
}

function buildAddressLine(addr?: {
  street?: string;
  number?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  zipCode?: string;
}): string {
  if (!addr) return '';
  const parts: string[] = [];
  if (addr.street) {
    parts.push(addr.number ? `${addr.street}, ${addr.number}` : addr.street);
  }
  if (addr.neighborhood) parts.push(addr.neighborhood);
  if (addr.city) {
    parts.push(addr.state ? `${addr.city}/${addr.state}` : addr.city);
  }
  if (addr.zipCode) parts.push(`CEP ${addr.zipCode}`);
  return parts.join(' - ');
}

/**
 * Gera um arquivo PDF profissional em formato A4 contendo todos os dados do pedido/orçamento/bonificação.
 */
export async function generateOrderPdfFile(
  order: Order,
  fallbackCompany?: Company
): Promise<{ file: File; blob: Blob; fileName: string }> {
  const dbState = Database.getState();
  const allCompanies = dbState.companies || [];
  const activeCompany =
    allCompanies.find((c) => c.id === (order.companyId || fallbackCompany?.id)) ||
    fallbackCompany ||
    allCompanies[0];
  const matrizCompany = allCompanies.find((c) => c.type === 'matriz');
  const companyLogoUrl = activeCompany?.logoUrl || matrizCompany?.logoUrl;

  const customerDetails: Customer | undefined = order.customerId
    ? (dbState.customers || []).find((c) => c.id === order.customerId)
    : undefined;

  const printerConfig = Database.getPrinterConfig();
  const isBonus = isBonusOrder(order);
  const isQuote = order.type === 'orcamento';
  const { printableItems, printableSubtotal } = computePrintableOrderData(order);
  const referenceTotal = getOrderReferenceTotal(order);
  const paymentMethodLabel = formatPaymentMethodLabel(order);
  const paymentTermLabel = formatPaymentTermLabel(order);
  const freightTotal = isBonus ? 0 : Math.max(0, Number((order as any).freightTotal || 0));

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
    compress: true,
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;
  const contentWidth = pageWidth - margin * 2;
  let y = 12;

  const logoAsset = await loadImageAsDataUrl(companyLogoUrl);

  // =========================================================================
  // 1. CABEÇALHO DA EMPRESA + CARTÃO DO DOCUMENTO
  // =========================================================================
  const headerTop = y;
  const rightCardWidth = 64;
  const leftWidth = contentWidth - rightCardWidth - 4;
  let textStartX = margin;

  if (logoAsset) {
    try {
      doc.addImage(logoAsset.dataUrl, logoAsset.format, margin, headerTop, 18, 18, undefined, 'FAST');
      textStartX = margin + 21;
    } catch {
      textStartX = margin;
    }
  }

  const companyName = (activeCompany?.tradeName || activeCompany?.name || 'GestãoFácil ERP').trim();
  const companyLegalName =
    activeCompany?.name && activeCompany.name !== companyName ? activeCompany.name.trim() : '';

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  const companyTitleLines = doc.splitTextToSize(companyName, leftWidth - (textStartX - margin));
  doc.text(companyTitleLines, textStartX, headerTop + 4.5);

  let leftY = headerTop + 4.5 + companyTitleLines.length * 4.8;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.setTextColor(71, 85, 105);

  if (companyLegalName) {
    const legalLines = doc.splitTextToSize(companyLegalName, leftWidth - (textStartX - margin));
    doc.text(legalLines, textStartX, leftY);
    leftY += legalLines.length * 3.6;
  }

  const companyMetaParts: string[] = [];
  if (activeCompany?.cnpjCpf) companyMetaParts.push(`CNPJ/CPF: ${activeCompany.cnpjCpf}`);
  if (activeCompany?.phone) companyMetaParts.push(`Tel: ${activeCompany.phone}`);
  if (companyMetaParts.length > 0) {
    doc.text(companyMetaParts.join('  |  '), textStartX, leftY);
    leftY += 3.8;
  }

  const companyAddr = buildAddressLine(activeCompany?.address);
  if (companyAddr) {
    const addrLines = doc.splitTextToSize(companyAddr, leftWidth - (textStartX - margin));
    doc.text(addrLines, textStartX, leftY);
    leftY += addrLines.length * 3.6;
  }

  if (activeCompany?.email) {
    doc.text(`E-mail: ${activeCompany.email}`, textStartX, leftY);
    leftY += 3.6;
  }

  // Cartão do número do documento à direita
  const docBadgeX = pageWidth - margin - rightCardWidth;
  const docBadgeHeight = 23;
  const badgeAccent = isBonus
    ? ([2, 132, 199] as const)
    : isQuote
    ? ([37, 99, 235] as const)
    : ([5, 150, 105] as const);

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.setLineWidth(0.35);
  doc.roundedRect(docBadgeX, headerTop, rightCardWidth, docBadgeHeight, 2.5, 2.5, 'FD');

  doc.setFillColor(badgeAccent[0], badgeAccent[1], badgeAccent[2]);
  doc.roundedRect(docBadgeX, headerTop, rightCardWidth, 6.2, 2.5, 2.5, 'F');
  doc.rect(docBadgeX, headerTop + 3.5, rightCardWidth, 2.7, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  const badgeTitle = isBonus
    ? 'PEDIDO DE BONIFICAÇÃO'
    : isQuote
    ? 'ORÇAMENTO COMERCIAL'
    : 'COMPROVANTE DE VENDA';
  doc.text(badgeTitle, docBadgeX + rightCardWidth / 2, headerTop + 4.3, { align: 'center' });

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text(`Nº ${order.number}`, docBadgeX + rightCardWidth / 2, headerTop + 12.2, { align: 'center' });

  doc.setTextColor(71, 85, 105);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  const emittedStr = new Date(order.createdAt).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  doc.text(`Emissão: ${emittedStr}`, docBadgeX + rightCardWidth / 2, headerTop + 17, { align: 'center' });
  if (isQuote && order.validityDate) {
    const valStr = order.validityDate.split('-').reverse().join('/');
    doc.text(`Validade: ${valStr}`, docBadgeX + rightCardWidth / 2, headerTop + 20.8, { align: 'center' });
  } else {
    doc.text(`Vendedor: ${(order.userName || '-').slice(0, 24)}`, docBadgeX + rightCardWidth / 2, headerTop + 20.8, {
      align: 'center',
    });
  }

  y = Math.max(leftY + 2, headerTop + docBadgeHeight + 4);

  // Linha divisória
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.4);
  doc.line(margin, y, pageWidth - margin, y);
  y += 4.5;

  // =========================================================================
  // 2. DADOS DO CLIENTE E CONDIÇÕES DO PEDIDO
  // =========================================================================
  const customerPhone = order.customerPhone || customerDetails?.whatsapp || customerDetails?.phone || '-';
  const customerDoc = customerDetails?.cpfCnpj || 'Não informado';
  const customerAddr = buildAddressLine(customerDetails);

  const clientBoxStartY = y;
  const clientLines = doc.splitTextToSize(order.customerName || 'Consumidor Final', contentWidth * 0.55);
  const addrLinesCust = customerAddr ? doc.splitTextToSize(`Endereço: ${customerAddr}`, contentWidth - 8) : [];
  const clientBoxHeight =
    14.5 + (clientLines.length - 1) * 4 + (addrLinesCust.length > 0 ? addrLinesCust.length * 3.8 + 1.5 : 0);

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, clientBoxStartY, contentWidth, clientBoxHeight, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text('CLIENTE', margin + 3.5, clientBoxStartY + 4.5);
  doc.text('CPF / CNPJ', margin + contentWidth * 0.6, clientBoxStartY + 4.5);
  doc.text('TELEFONE / WHATSAPP', margin + contentWidth * 0.8, clientBoxStartY + 4.5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 23, 42);
  doc.text(clientLines, margin + 3.5, clientBoxStartY + 9.2);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(customerDoc, margin + contentWidth * 0.6, clientBoxStartY + 9.2);
  doc.text(customerPhone, margin + contentWidth * 0.8, clientBoxStartY + 9.2);

  if (addrLinesCust.length > 0) {
    doc.setFontSize(7.8);
    doc.setTextColor(71, 85, 105);
    doc.text(addrLinesCust, margin + 3.5, clientBoxStartY + 13.5 + (clientLines.length - 1) * 4);
  }

  y = clientBoxStartY + clientBoxHeight + 4;

  // Faixa de bonificação se aplicável
  if (isBonus) {
    doc.setFillColor(224, 242, 254);
    doc.setDrawColor(125, 211, 252);
    doc.roundedRect(margin, y, contentWidth, 8.5, 2, 2, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(3, 105, 161);
    doc.text(
      'OPERAÇÃO DE BONIFICAÇÃO / CORTESIA — SEM COBRANÇA FINANCEIRA',
      pageWidth / 2,
      y + 5.5,
      { align: 'center' }
    );
    y += 12;
  }

  // =========================================================================
  // 3. TABELA DE ITENS DO PEDIDO (COM QUEBRA AUTOMÁTICA DE PÁGINA)
  // =========================================================================
  const colX = {
    idx: margin + 2,
    code: margin + 10,
    desc: margin + 30,
    qty: margin + (isBonus ? 124 : 110),
    unit: margin + (isBonus ? 140 : 124),
    unitPrice: margin + (isBonus ? 162 : 146),
    discount: margin + 165,
    total: pageWidth - margin - 2,
  };
  const descMaxWidth = isBonus ? 88 : 74;

  const drawItemsTableHeader = (startY: number): number => {
    doc.setFillColor(15, 23, 42);
    doc.roundedRect(margin, startY, contentWidth, 7.5, 1.5, 1.5, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(255, 255, 255);
    doc.text('#', colX.idx, startY + 5);
    doc.text('CÓDIGO', colX.code, startY + 5);
    doc.text('DESCRIÇÃO DO PRODUTO', colX.desc, startY + 5);
    doc.text('QTD', colX.qty, startY + 5, { align: 'right' });
    doc.text('UN', colX.unit, startY + 5, { align: 'center' });
    doc.text('UNITÁRIO', colX.unitPrice, startY + 5, { align: 'right' });
    if (!isBonus) {
      doc.text('DESC.', colX.discount, startY + 5, { align: 'right' });
    }
    doc.text(isBonus ? 'REF.' : 'TOTAL', colX.total, startY + 5, { align: 'right' });
    return startY + 8.5;
  };

  y = drawItemsTableHeader(y);

  printableItems.forEach((item, index) => {
    const descLines = doc.splitTextToSize(item.description || 'Produto', descMaxWidth);
    const rowHeight = Math.max(7, descLines.length * 4 + 2.8);

    // Quebra de página se necessário
    if (y + rowHeight > pageHeight - 24) {
      doc.addPage();
      y = 14;
      y = drawItemsTableHeader(y);
    }

    if (index % 2 === 1) {
      doc.setFillColor(248, 250, 252);
      doc.rect(margin, y - 0.5, contentWidth, rowHeight, 'F');
    }

    const rowMidY = y + 3.8;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(100, 116, 139);
    doc.text(String(index + 1).padStart(2, '0'), colX.idx, rowMidY);

    doc.setFontSize(7.5);
    doc.text((item.productCode || '-').slice(0, 12), colX.code, rowMidY);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(15, 23, 42);
    doc.text(descLines, colX.desc, rowMidY);

    doc.setFont('helvetica', 'normal');
    doc.text(formatQuantity(item.quantity), colX.qty, rowMidY, { align: 'right' });
    doc.text((item.unit || 'UN').slice(0, 5), colX.unit, rowMidY, { align: 'center' });
    doc.text(formatCurrency(item.printedUnitPrice), colX.unitPrice, rowMidY, { align: 'right' });

    if (!isBonus) {
      if (item.printedDiscountValue > 0) {
        doc.setTextColor(180, 83, 9);
        doc.text(`-${formatCurrency(item.printedDiscountValue)}`, colX.discount, rowMidY, { align: 'right' });
      } else {
        doc.setTextColor(148, 163, 184);
        doc.text('-', colX.discount, rowMidY, { align: 'right' });
      }
    }

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(15, 23, 42);
    doc.text(formatCurrency(item.printedTotal), colX.total, rowMidY, { align: 'right' });

    // Linha fina separadora
    doc.setDrawColor(241, 245, 249);
    doc.setLineWidth(0.25);
    doc.line(margin, y + rowHeight - 0.5, pageWidth - margin, y + rowHeight - 0.5);

    y += rowHeight;
  });

  y += 5;

  // =========================================================================
  // 4. RESUMO FINANCEIRO & CONDIÇÕES DE PAGAMENTO
  // =========================================================================
  const summaryNeededHeight = 46;
  if (y + summaryNeededHeight > pageHeight - 16) {
    doc.addPage();
    y = 14;
  }

  const leftInfoWidth = contentWidth * 0.54;
  const rightTotalsWidth = contentWidth - leftInfoWidth - 5;
  const rightTotalsX = margin + leftInfoWidth + 5;
  const summaryStartY = y;

  // Lado esquerdo: Pagamento e Observações
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.setLineWidth(0.3);

  const notesText = (order.notes || '').trim();
  const wrappedNotes = notesText ? doc.splitTextToSize(`Obs.: ${notesText}`, leftInfoWidth - 7) : [];
  const leftCardHeight = Math.max(26, 17 + (wrappedNotes.length > 0 ? wrappedNotes.length * 3.6 + 3 : 0));

  doc.roundedRect(margin, summaryStartY, leftInfoWidth, leftCardHeight, 2, 2, 'FD');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(100, 116, 139);
  doc.text('CONDIÇÕES COMERCIAIS', margin + 3.5, summaryStartY + 5);

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);
  doc.text(`Forma de Pagto: ${paymentMethodLabel}`, margin + 3.5, summaryStartY + 10.2);
  doc.setFont('helvetica', 'normal');
  doc.text(`Prazo: ${paymentTermLabel}`, margin + 3.5, summaryStartY + 14.8);

  if (wrappedNotes.length > 0) {
    doc.setFontSize(7.5);
    doc.setTextColor(71, 85, 105);
    doc.text(wrappedNotes, margin + 3.5, summaryStartY + 19.8);
  }

  // Lado direito: Totais
  const totalsRows: Array<{ label: string; value: string; color?: readonly [number, number, number] }> = [];
  if (isBonus) {
    totalsRows.push({
      label: 'Valor de Referência:',
      value: formatCurrency(referenceTotal || printableSubtotal),
      color: [71, 85, 105],
    });
  } else {
    totalsRows.push({ label: 'Subtotal:', value: formatCurrency(printableSubtotal), color: [51, 65, 85] });
    if (order.discountTotal > 0) {
      totalsRows.push({
        label: 'Desconto:',
        value: `-${formatCurrency(order.discountTotal)}`,
        color: [180, 83, 9],
      });
    }
    if (freightTotal > 0) {
      totalsRows.push({
        label: 'Frete:',
        value: `+${formatCurrency(freightTotal)}`,
        color: [51, 65, 85],
      });
    }
  }

  const rightCardHeight = Math.max(26, totalsRows.length * 5.2 + 15);
  doc.setFillColor(255, 255, 255);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(rightTotalsX, summaryStartY, rightTotalsWidth, rightCardHeight, 2, 2, 'FD');

  let ty = summaryStartY + 6;
  totalsRows.forEach((row) => {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(row.color ? row.color[0] : 51, row.color ? row.color[1] : 65, row.color ? row.color[2] : 85);
    doc.text(row.label, rightTotalsX + 3.5, ty);
    doc.setFont('helvetica', 'bold');
    doc.text(row.value, rightTotalsX + rightTotalsWidth - 3.5, ty, { align: 'right' });
    ty += 5.2;
  });

  // Faixa de TOTAL
  const totalBandY = summaryStartY + rightCardHeight - 10.5;
  doc.setFillColor(isBonus ? 224 : 236, isBonus ? 242 : 253, isBonus ? 254 : 245);
  doc.roundedRect(rightTotalsX + 1.2, totalBandY, rightTotalsWidth - 2.4, 9.3, 1.5, 1.5, 'F');

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(isBonus ? 3 : 4, isBonus ? 105 : 120, isBonus ? 161 : 87);
  doc.text(isBonus ? 'TOTAL A COBRAR:' : 'TOTAL DO PEDIDO:', rightTotalsX + 3.5, totalBandY + 6.2);
  doc.setFontSize(12);
  doc.text(
    formatCurrency(isBonus ? 0 : order.total),
    rightTotalsX + rightTotalsWidth - 3.5,
    totalBandY + 6.4,
    { align: 'right' }
  );

  y = summaryStartY + Math.max(leftCardHeight, rightCardHeight) + 8;

  // =========================================================================
  // 5. RODAPÉ COMERCIAL + NUMERAÇÃO DE PÁGINAS
  // =========================================================================
  const totalPages = doc.getNumberOfPages();
  const footerText =
    (printerConfig.footerMessage || '*** DOCUMENTO NÃO FISCAL ***  |  Obrigado pela preferência e confiança!').replace(
      /\n+/g,
      '  •  '
    );

  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.3);
    doc.line(margin, pageHeight - 15, pageWidth - margin, pageHeight - 15);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    const wrappedFooter = doc.splitTextToSize(footerText, contentWidth);
    doc.text(wrappedFooter[0] || footerText, pageWidth / 2, pageHeight - 10.8, { align: 'center' });

    doc.setFontSize(7);
    doc.setTextColor(148, 163, 184);
    doc.text('Documento emitido pelo GestãoFácil ERP', margin, pageHeight - 6.2);
    doc.text(`Página ${p} de ${totalPages}`, pageWidth - margin, pageHeight - 6.2, { align: 'right' });
  }

  const fileName = buildOrderPdfFileName(order);
  const blob = doc.output('blob');
  const file = new File([blob], fileName, { type: 'application/pdf' });

  return { file, blob, fileName };
}

function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1500);
}

function openExternalLink(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
  }, 500);
}

/**
 * Gera o PDF do pedido e compartilha diretamente para o WhatsApp:
 * - No celular (Android/iOS/PWA): usa Web Share API com o arquivo .PDF anexado nativamente para escolher o contato no WhatsApp.
 * - No computador (fallback sem suporte a share de arquivos): baixa o arquivo .PDF automaticamente e abre a conversa do WhatsApp do cliente.
 */
export async function shareOrderPdfViaWhatsApp(
  order: Order,
  fallbackCompany?: Company
): Promise<OrderPdfShareResult> {
  const { file, blob, fileName } = await generateOrderPdfFile(order, fallbackCompany);

  const dbState = Database.getState();
  const activeCompany =
    (dbState.companies || []).find((c) => c.id === (order.companyId || fallbackCompany?.id)) ||
    fallbackCompany ||
    dbState.companies?.[0];
  const customerDetails = order.customerId
    ? (dbState.customers || []).find((c) => c.id === order.customerId)
    : undefined;

  const docLabel = isBonusOrder(order)
    ? 'Pedido de Bonificação'
    : order.type === 'orcamento'
    ? 'Orçamento'
    : 'Comprovante de Venda';
  const companyLabel = activeCompany?.tradeName || activeCompany?.name || 'GestãoFácil ERP';
  const shortCaption = `Olá ${order.customerName}, segue o PDF do ${docLabel} Nº ${order.number} (${companyLabel}).`;

  // 1) Compartilhamento nativo com arquivo .PDF (principal fluxo no celular / Venda Mobile)
  const nav = typeof navigator !== 'undefined' ? (navigator as any) : null;
  if (nav && typeof nav.share === 'function' && typeof nav.canShare === 'function') {
    let canShareFiles = false;
    try {
      canShareFiles = Boolean(nav.canShare({ files: [file] }));
    } catch {
      canShareFiles = false;
    }

    if (canShareFiles) {
      try {
        await nav.share({
          files: [file],
          title: `${docLabel} ${order.number}`,
          text: shortCaption,
        });
        return { method: 'native_share', fileName };
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return { method: 'cancelled', fileName };
        }
        // Alguns navegadores mobile exigem compartilhar apenas { files } sem text/title
        try {
          await nav.share({ files: [file] });
          return { method: 'native_share', fileName };
        } catch (retryErr: any) {
          if (retryErr?.name === 'AbortError') {
            return { method: 'cancelled', fileName };
          }
        }
      }
    }
  }

  // 2) Fallback Desktop / navegadores sem Web Share de arquivos:
  // Baixa o arquivo .PDF automaticamente e abre o chat do cliente no WhatsApp para anexar o PDF
  triggerBlobDownload(blob, fileName);

  const phone = formatBrazilWhatsAppPhone(
    order.customerPhone || customerDetails?.whatsapp || customerDetails?.phone
  );
  const waUrl = phone
    ? `https://wa.me/${phone}?text=${encodeURIComponent(shortCaption)}`
    : `https://wa.me/?text=${encodeURIComponent(shortCaption)}`;
  openExternalLink(waUrl);

  return { method: 'download_and_whatsapp', fileName };
}
