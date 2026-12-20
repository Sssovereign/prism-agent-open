/** 模态对话框内的键盘焦点循环（对齐 ConfirmationDialog 的 Tab 处理，供按 open 开关的预览层复用）：
 *  焦点在容器内按 Tab／Shift+Tab 顺序走，走到两端或落在容器外时绕回；容器内没有可聚焦元素时保持不动。 */
const FOCUSABLE = 'button:not(:disabled),[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

/** 纯判定：焦点在下标 index（不在容器内为 -1）时 Tab 是否需要接管；返回要聚焦的下标，undefined 表示交给浏览器默认顺序。 */
export function wrappedFocusIndex(index: number, count: number, shiftKey: boolean): number | undefined {
  if (count <= 0) return -1;
  if (shiftKey) return index <= 0 ? count - 1 : undefined;
  return index === -1 || index === count - 1 ? 0 : undefined;
}

/** 在 keydown 捕获阶段调用：只在焦点会跳出容器时接管并阻止默认行为。 */
export function cycleModalFocus(container: HTMLElement, event: Pick<KeyboardEvent, 'shiftKey' | 'preventDefault'>, active: Element | null = typeof document === 'undefined' ? null : document.activeElement): void {
  const nodes = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(node => !node.closest('[hidden],[inert]'));
  const target = wrappedFocusIndex(active ? nodes.indexOf(active as HTMLElement) : -1, nodes.length, event.shiftKey);
  if (target === undefined) return;
  event.preventDefault();
  if (target >= 0) nodes[target]?.focus();
}
