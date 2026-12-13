/**
 * Utilitário puro de rolagem automática inteligente para a barra lateral (Sidebar).
 *
 * Responsabilidades:
 * 1) Converter coordenadas de getBoundingClientRect() para o espaço interno do
 *    contêiner rolável considerando o scrollTop atual.
 * 2) Calcular o deslocamento mínimo necessário para exibir o bloco expandido
 *    sem rolar desnecessariamente quando tudo já está visível.
 * 3) Garantir prioridade absoluta à visualização do título do menu clicado e dos
 *    primeiros submenus quando o bloco expandido ultrapassar a altura disponível.
 */

export interface SimpleVerticalRect {
  top: number;
  bottom: number;
  height?: number;
}

export interface RelativeGroupBounds {
  groupTop: number;
  groupBottom: number;
  groupHeight: number;
}

export interface SmartSidebarScrollInput {
  currentScrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  groupTop: number;
  groupBottom: number;
  groupHeight?: number;
  topMargin?: number;
  bottomMargin?: number;
  minDeltaPx?: number;
}

/**
 * Converte coordenadas relativas à viewport (getBoundingClientRect) em coordenadas
 * absolutas dentro do conteúdo rolável do contêiner, levando em conta scrollTop atual.
 */
export function measureRelativeGroupBounds(
  containerRect: SimpleVerticalRect,
  groupRect: SimpleVerticalRect,
  currentScrollTop: number
): RelativeGroupBounds {
  const safeScrollTop = Number.isFinite(currentScrollTop) ? currentScrollTop : 0;
  const groupTop = groupRect.top - containerRect.top + safeScrollTop;
  const groupBottom = groupRect.bottom - containerRect.top + safeScrollTop;
  const rawHeight =
    groupRect.height !== undefined && Number.isFinite(groupRect.height)
      ? groupRect.height
      : groupBottom - groupTop;
  const groupHeight = Math.max(0, rawHeight);

  return {
    groupTop,
    groupBottom,
    groupHeight,
  };
}

/**
 * Calcula a posição vertical alvo (scrollTop) ideal após expandir um menu lateral.
 * Retorna `null` quando nenhuma rolagem é necessária (já totalmente visível ou sem overflow).
 */
export function computeSmartSidebarScrollTarget(input: SmartSidebarScrollInput): number | null {
  const {
    currentScrollTop,
    clientHeight,
    scrollHeight,
    groupTop,
    groupBottom,
    groupHeight,
    topMargin = 12,
    bottomMargin = 12,
    minDeltaPx = 2,
  } = input;

  if (
    !Number.isFinite(currentScrollTop) ||
    !Number.isFinite(clientHeight) ||
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(groupTop) ||
    !Number.isFinite(groupBottom) ||
    clientHeight <= 0 ||
    scrollHeight <= clientHeight
  ) {
    return null;
  }

  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  const effectiveHeight =
    groupHeight !== undefined && Number.isFinite(groupHeight)
      ? Math.max(0, groupHeight)
      : Math.max(0, groupBottom - groupTop);

  const visibleTop = currentScrollTop;
  const visibleBottom = currentScrollTop + clientHeight;

  const isTopVisible = groupTop >= visibleTop + topMargin;
  const isBottomVisible = groupBottom <= visibleBottom - bottomMargin;

  // Caso 1: Título e todos os submenus já estão completamente visíveis -> não rolar
  if (isTopVisible && isBottomVisible) {
    return null;
  }

  let targetScrollTop: number;
  const maxAllowedScrollToKeepTitleVisible = groupTop - topMargin;

  // Caso 2: Bloco expandido maior que a altura útil da barra lateral ->
  // prioriza exibir o título do menu no topo e o máximo possível dos primeiros submenus
  if (effectiveHeight + topMargin + bottomMargin > clientHeight) {
    targetScrollTop = maxAllowedScrollToKeepTitleVisible;
  } else if (!isBottomVisible) {
    // Caso 3: Bloco cabe inteiro, mas parte/todo dos submenus ficou abaixo da dobra ->
    // rola apenas o necessário para mostrar todos os submenus, sem jamais esconder o título
    const bottomAligned = groupBottom - clientHeight + bottomMargin;
    targetScrollTop = Math.min(bottomAligned, maxAllowedScrollToKeepTitleVisible);
  } else {
    // Caso 4: Título parcialmente oculto acima do topo visível -> traz o título para dentro
    targetScrollTop = maxAllowedScrollToKeepTitleVisible;
  }

  const clampedTarget = Math.max(0, Math.min(maxScrollTop, Math.round(targetScrollTop)));

  if (Math.abs(clampedTarget - currentScrollTop) < minDeltaPx) {
    return null;
  }

  return clampedTarget;
}

/**
 * Executa a rolagem vertical suave no contêiner, respeitando prefers-reduced-motion
 * e oferecendo fallback seguro caso scrollTo com opções não seja suportado.
 */
export function scrollElementVertically(
  element: Pick<HTMLElement, 'scrollTop'> & {
    scrollTo?: (options: ScrollToOptions) => void;
  },
  targetTop: number
): void {
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

  if (typeof element.scrollTo === 'function') {
    try {
      element.scrollTo({ top: targetTop, behavior });
      return;
    } catch {
      // Fallback para navegadores sem suporte a ScrollToOptions
    }
  }
  element.scrollTop = targetTop;
}
