const STYLE_ID = 'boss-agent-owner-product-presentation'

/** Presentation-only accent variables and Boss Agent-owned visual states. Native
 * Harness components, including the Conversation and its failure banners, are
 * never hidden or replaced here. */
const styleText = `
:root {
  --boss-agent-owner-accent: #126c63;
  --boss-agent-owner-accent-soft: rgba(18, 108, 99, 0.12);
  --boss-agent-owner-accent-line: rgba(18, 108, 99, 0.32);
}
:root[data-boss-agent-owner-surface='employee'] {
  --boss-agent-owner-accent: #5b45b5;
  --boss-agent-owner-accent-soft: rgba(91, 69, 181, 0.13);
  --boss-agent-owner-accent-line: rgba(91, 69, 181, 0.34);
}
[data-boss-agent-owner-role='butler'] {
  border-left: 3px solid var(--boss-agent-owner-accent);
  background: var(--boss-agent-owner-shell-subtle, #f6f8f6);
}
[data-boss-agent-owner-role='employee'] {
  border-left: 3px solid var(--boss-agent-owner-accent);
  background: var(--boss-agent-owner-shell-subtle, #f6f8f6);
}
[data-boss-agent-owner-page] h1,
[data-boss-agent-owner-page] [data-boss-agent-owner-title] {
  color: var(--boss-agent-owner-accent);
  font-weight: 600;
}
:root[data-boss-agent-owner-surface='employee'] [data-boss-agent-owner-page] {
  background: var(--boss-agent-owner-shell-subtle, #f6f8f6);
}
[data-boss-agent-owner-page] [data-employee-id],
[data-boss-agent-owner-page] [data-connection-id] {
  border-left: 4px solid var(--boss-agent-owner-accent-line);
}
[data-boss-agent-owner-hero] {
  display: grid;
  justify-items: center;
  gap: 8px;
  color: var(--boss-agent-owner-accent);
  font-weight: 600;
}
[data-boss-agent-owner-page] button,
[data-boss-agent-owner-hero] button {
  border-color: var(--boss-agent-owner-accent-line);
}
[data-boss-agent-owner-status] {
  position: fixed;
  top: 18px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 8;
  pointer-events: auto;
  max-width: min(620px, calc(100vw - 40px));
  border-radius: 999px;
  padding: 8px 16px;
  font-size: 12px;
  line-height: 18px;
  background: var(--dsw-alias-bg-module-platform, #fff);
  border: 1px solid var(--boss-agent-owner-accent-line);
  color: var(--boss-agent-owner-accent);
}
[data-boss-agent-owner-status][data-degraded='true'] {
  border-radius: 12px;
  border-color: var(--dsw-alias-state-error-primary, #a33);
  color: var(--dsw-alias-state-error-primary, #a33);
  background: var(--dsw-alias-bg-module-platform, #fff);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
}
[data-slot-error^='main'],
[data-slot-error^='shell.overlay'],
[data-slot-error^='sidebar.footer.action'] {
  min-height: 12px;
  border: 1px solid var(--dsw-alias-state-error-primary, #a33);
}
`

/** Install the product's own presentation layer once. No DOM observation and
 * no native Harness UI is hidden, rewritten or replaced. */
export function applyOwnerWorkspacePresentation(): void {
  if (document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = styleText
  document.head.append(style)
}
