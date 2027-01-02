/** Only add a tab stop while the element has horizontally scrollable content. */
export function enableScrolling(selector: string) {
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target.scrollWidth > target.clientWidth) target.setAttribute('tabindex', '0');
      else target.removeAttribute('tabindex');
    }
  });
  document.querySelectorAll(selector).forEach(el => observer.observe(el));
}
