/**
 * Client half of the `rate-limit-watch` bundle.
 *
 * Contributes one row to the conversation's "..." menu, so the watch can be switched on
 * or off without typing anything. The row asks the Host for the current state when the
 * menu opens and shows what the next click will do. Switching the watch on asks for the
 * retry interval first, so the user can pick a cadence instead of always waiting an hour.
 *
 * The row renders its own `role="menuitem"` button: the shared menu owns keyboard
 * navigation and focus return for every such button, and the local styles below copy the
 * host's menu cell so the row sits flush with the built-in actions.
 *
 * The interval dialog belongs to the menu row rather than to the frame-wide overlay: a
 * Remote call made from an overlay entry never settles in this Harness, while the very
 * same call made from the menu row does. The row therefore keeps the menu open while the
 * dialog is up and closes it once the user confirms or cancels.
 */

window.__ModuleLoader__.load({
  id: 'dsh-rate-limit-watch',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // The dialog is rendered from the menu row's own React tree, so a Remote call it
    // makes carries the same context a call from the row does. The portal only moves the
    // markup out of the menu's clipping box.
    let createPortal = null
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = null
    }

    /** The locale namespace for this plugin's visible text. */
    const NS = 'rateLimitWatch'

    /** Minutes between two retries, used when the user does not choose another value. */
    const DEFAULT_MINUTES = 60

    /** Dictionaries; Simplified Chinese is the key-set source of truth. */
    const dictionaries = {
      zh: {
        'label.toggle': '限流自动重试',
        'label.enable': '开启限流监控',
        'label.disable': '关闭限流监控',
        'label.failed': '无法修改限流监控',
        'dialog.title': '开启限流监控',
        'dialog.description': '配额耗尽时，每隔多久自动重试一次？',
        'dialog.field': '重试间隔（分钟）',
        'dialog.unit': '分钟',
        'dialog.confirm': '开启',
        'dialog.cancel': '取消',
        'dialog.close': '关闭',
        'dialog.invalid': '请输入大于等于 1 的分钟数。',
      },
      en: {
        'label.toggle': 'Rate-limit auto-retry',
        'label.enable': 'Enable rate-limit watch',
        'label.disable': 'Disable rate-limit watch',
        'label.failed': 'Could not change the rate-limit watch',
        'dialog.title': 'Enable rate-limit watch',
        'dialog.description': 'How often should it retry once the quota is exhausted?',
        'dialog.field': 'Retry interval (minutes)',
        'dialog.unit': 'minutes',
        'dialog.confirm': 'Enable',
        'dialog.cancel': 'Cancel',
        'dialog.close': 'Close',
        'dialog.invalid': 'Enter a number of minutes of at least 1.',
      },
    }

    /**
     * The row's own styles. They copy the host's menu cell (spacing, radius, and the
     * hover and focus fill) and keep only theme-token references, so the row follows the
     * active light or dark theme. The class names are prefixed because the host's own
     * stylesheet is not importable.
     */
    const STYLE = `
.rlw-menu-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: var(--dsh-menu-row-height);
  padding: 6px 8px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
  text-align: left;
}
.rlw-menu-item:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.rlw-menu-item:focus-visible:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  outline: none;
}
.rlw-menu-item:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.rlw-menu-item-icon {
  display: inline-flex;
  flex: none;
  width: 14px;
  height: 14px;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-menu-icon);
}
.rlw-menu-item-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The interval dialog copies the host's modal card, input, and button atoms. */
.rlw-modal-root {
  pointer-events: auto;
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.rlw-modal-mask {
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur);
}
.rlw-modal-mask::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-mask-1);
}
.rlw-modal-dialog {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: 20px;
  width: min(380px, 100%);
  padding: 0 0 24px;
  overflow: hidden;
  border: 0;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
}
.rlw-modal-dialog:focus {
  outline: none;
}
.rlw-modal-content {
  display: flex;
  flex-direction: column;
  width: 100%;
}
.rlw-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 22px 24px 12px;
}
.rlw-modal-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.rlw-modal-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.rlw-modal-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.rlw-modal-description {
  margin: 0;
  padding: 0 24px;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
}
.rlw-modal-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin-top: 20px;
  padding: 0 24px;
}
.rlw-modal-header + .rlw-modal-body {
  margin-top: 8px;
}
.rlw-modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 24px;
}
.rlw-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rlw-field-label {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.rlw-input-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.rlw-input-wrap:focus-within {
  border-color: var(--dsw-alias-state-business-primary);
}
.rlw-input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
.rlw-input-unit {
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}
.rlw-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: none;
  border-radius: var(--dsw-radius-md);
  cursor: pointer;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
  background: transparent;
  padding: 0 14px;
  height: 36px;
}
.rlw-button:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
.rlw-button-primary {
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
}
@media (hover: hover) {
  .rlw-button-primary:hover:not(:disabled) {
    background: var(--dsw-alias-button-primary-hover);
  }
  .rlw-button-outline:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.rlw-modal-error {
  margin: 8px 0 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-state-warn-primary);
}
`

    /**
     * The row's glyph: a clock face for the scheduled watchdog. It follows the host's icon
     * conventions (a 16-unit box, a current-color stroke that keeps its width when the box
     * is scaled down, and a decorative role), so it sits in the menu's icon column like the
     * built-in actions do.
     * @returns {object} The icon element.
     */
    function WatchIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        strokeWidth: 1,
        'aria-hidden': 'true',
      },
      h('path', {
        vectorEffect: 'non-scaling-stroke',
        d: 'M14.2 8A6.2 6.2 0 1 1 1.8 8A6.2 6.2 0 1 1 14.2 8',
        stroke: 'currentColor',
      }),
      h('path', {
        vectorEffect: 'non-scaling-stroke',
        d: 'M8 4.4V8L10.6 9.7',
        stroke: 'currentColor',
      }))
    }

    /** The close button's glyph, drawn with the same conventions as the host's icons. */
    function CloseIcon() {
      return h('svg', {
        width: 14,
        height: 14,
        viewBox: '0 0 16 16',
        fill: 'none',
        strokeWidth: 1,
        'aria-hidden': 'true',
      }, h('path', {
        vectorEffect: 'non-scaling-stroke',
        d: 'M4 4l8 8M12 4l-8 8',
        stroke: 'currentColor',
      }))
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote:commands'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'rate-limit-watch: locale')

        /**
         * Read the watch state the Host reports for one Session.
         * @param {string} sessionId - Session to read.
         * @param {AbortSignal} [signal] - Cancellation for the request.
         * @returns {Promise<object | undefined>} The state, or undefined when it is unknown.
         */
        async function readState(sessionId, signal) {
          const response = await ctx.remote.commands.execute(
            sessionId,
            '/rate-limit-watch status',
            [],
            signal,
          )
          // A Remote call answers with an envelope: `ok` says whether it was admitted,
          // and `value` carries the decoded result.
          if (!response.ok || response.value === undefined) return undefined
          const result = response.value.result
          if (result.kind !== 'success' || typeof result.text !== 'string') return undefined
          const parsed = JSON.parse(result.text)
          return typeof parsed?.watching === 'boolean' ? parsed : undefined
        }

        /**
         * Run one watch command against the Host.
         * @param {string} sessionId - Session the command belongs to.
         * @param {string} line - The command line.
         * @returns {Promise<boolean>} Whether the Host accepted and ran it.
         */
        async function runCommand(sessionId, line) {
          const controller = new AbortController()
          const response = await ctx.remote.commands.execute(sessionId, line, [], controller.signal)
          return response.ok === true
            && response.value !== undefined
            && response.value.result.kind === 'success'
        }

        /**
         * The interval dialog. It asks for the retry cadence and answers the Host with it.
         * @param {object} props - The session to watch and the close callback.
         * @returns {object} The dialog element.
         */
        function IntervalDialog(props) {
          const { sessionId, onClose } = props
          const [minutes, setMinutes] = React.useState(String(DEFAULT_MINUTES))
          const [invalid, setInvalid] = React.useState(false)
          const [busy, setBusy] = React.useState(false)
          const inputRef = React.useRef(null)

          React.useEffect(() => {
            const node = inputRef.current
            if (node !== null) {
              node.focus()
              node.select()
            }
          }, [])

          const close = React.useCallback(() => {
            if (busy) return
            onClose()
          }, [busy, onClose])

          // Escape must not dismiss anything while the dialog is up: the host menu listens
          // for Escape on `document` in the capture phase and would close itself — taking
          // this dialog with it, since the dialog lives in the menu row's React tree.
          // Swallow Escape at the window's capture phase, before the menu or the page sees it.
          React.useEffect(() => {
            const swallowEscape = (event) => {
              if (event.key !== 'Escape') return
              event.stopPropagation()
              event.preventDefault()
            }
            window.addEventListener('keydown', swallowEscape, true)
            return () => window.removeEventListener('keydown', swallowEscape, true)
          }, [])

          const confirm = () => {
            const value = Number(minutes)
            if (!Number.isFinite(value) || value < 1) {
              setInvalid(true)
              return
            }
            setBusy(true)
            void runCommand(sessionId, `/rate-limit-watch on ${Math.round(value)}`)
              .then((ok) => {
                setBusy(false)
                if (ok) onClose()
              })
              .catch(() => setBusy(false))
          }

          // The host menu dismisses itself on a document-level `pointerdown` outside the
          // menu DOM, and a portal dialog lives outside it. Stopping the event here keeps a
          // click on the input, its spinner, or the mask from counting as "outside": the
          // React portal dispatches at its container in `document.body`, which is before
          // the native event reaches `document`. Keyboard input is likewise kept away from
          // the hidden menu.
          return h('div', {
            className: 'rlw-modal-root',
            role: 'presentation',
            onPointerDown: (event) => { event.stopPropagation() },
            onKeyDown: (event) => { event.stopPropagation() },
          },
            h('div', {
              className: 'rlw-modal-mask',
              'aria-hidden': 'true',
            }),
            h('div', {
              className: 'rlw-modal-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t('dialog.title'),
            },
            h('div', { className: 'rlw-modal-content' },
              h('div', { className: 'rlw-modal-header' },
                h('h2', { className: 'rlw-modal-title' }, t('dialog.title')),
                h('button', {
                  type: 'button',
                  className: 'rlw-modal-close',
                  'aria-label': t('dialog.close'),
                  onClick: close,
                }, CloseIcon())),
              h('p', { className: 'rlw-modal-description' }, t('dialog.description')),
              h('div', { className: 'rlw-modal-body' },
                h('label', { className: 'rlw-field' },
                  h('span', { className: 'rlw-field-label' }, t('dialog.field')),
                  h('span', { className: 'rlw-input-wrap' },
                    h('input', {
                      ref: inputRef,
                      className: 'rlw-input',
                      type: 'number',
                      min: '1',
                      step: '1',
                      inputMode: 'numeric',
                      value: minutes,
                      'data-modal-autofocus': 'true',
                      onChange: (event) => {
                        setMinutes(event.target.value)
                        setInvalid(false)
                      },
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') confirm()
                      },
                    }),
                    h('span', { className: 'rlw-input-unit' }, t('dialog.unit'))),
                invalid
                  ? h('p', { className: 'rlw-modal-error', role: 'alert' }, t('dialog.invalid'))
                  : null))),
            h('div', { className: 'rlw-modal-footer' },
              h('button', {
                type: 'button',
                className: 'rlw-button rlw-button-outline',
                disabled: busy,
                onClick: close,
              }, t('dialog.cancel')),
              h('button', {
                type: 'button',
                className: 'rlw-button rlw-button-primary',
                disabled: busy,
                onClick: confirm,
              }, t('dialog.confirm')))))
        }

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register(
          { name: 'sidebar.workspaces.session.menu.item', id: 'rate-limit-watch', order: 300 },
          function RateLimitWatchMenuItem(props) {
            const { sessionId, useMenuOpenState } = props
            const [, setMenuOpen] = useMenuOpenState()
            // The state is unknown until the Host answers, so the row starts neutral.
            const [state, setState] = React.useState(undefined)
            const [failed, setFailed] = React.useState(false)
            // The dialog belongs to this row: a Remote call made from the frame-wide
            // overlay never settles, while the same call made here does.
            const [dialogOpen, setDialogOpen] = React.useState(false)
            // The menu popup element while the dialog is up. It is hidden rather than
            // closed: keeping it mounted is what keeps this row — and with it the working
            // Remote-call context — alive while the dialog is open.
            const menuElRef = React.useRef(null)

            React.useEffect(() => () => {
              const el = menuElRef.current
              if (el !== null) el.style.visibility = ''
            }, [])

            React.useEffect(() => {
              let alive = true
              const controller = new AbortController()
              void readState(sessionId, controller.signal)
                .then((answer) => {
                  if (alive && answer !== undefined) setState(answer)
                })
                .catch(() => {
                  // A failed read keeps the neutral label; the next click still works.
                })
              return () => {
                alive = false
                controller.abort()
              }
            }, [sessionId])

            const closeMenu = React.useCallback(() => {
              // Do NOT make the hidden menu visible again here. The host's session menu is
              // the shared context menu: dismissing it starts an 80 ms fade-out during which
              // the popup stays in the DOM. Restoring `visibility` before that fade ends
              // flashes the whole dropdown for those 80 ms. Leaving it hidden lets the menu
              // fade out unseen and disappear with the row; a fresh open mounts a fresh
              // popup, so there is no stale hidden style to undo for the next open.
              menuElRef.current = null
              setDialogOpen(false)
              setMenuOpen(false)
            }, [setMenuOpen])

            const onClick = (event) => {
              // A watch that is already on is switched off straight away; switching one
              // on asks for the cadence first, so the user picks it instead of accepting
              // the default.
              if (state?.watching === true) {
                void runCommand(sessionId, '/rate-limit-watch off')
                  .then((ok) => {
                    if (!ok) { setFailed(true); return }
                    setMenuOpen(false)
                  })
                  .catch(() => setFailed(true))
                return
              }
              // Hide the dropdown behind the dialog. The host's menu popup is the closest
              // `[data-menu-popup]` / `[role="menu"]` ancestor of the row's button.
              const el = event?.currentTarget?.closest?.('[data-menu-popup], [role="menu"]')
              if (el !== undefined && el !== null) {
                el.style.visibility = 'hidden'
                menuElRef.current = el
              }
              setDialogOpen(true)
            }

            const label = failed
              ? t('label.failed')
              : state === undefined
                ? t('label.toggle')
                : state.watching
                  ? t('label.disable')
                  : t('label.enable')

            return h(React.Fragment, null,
              h('style', null, STYLE),
              h('button', {
                type: 'button',
                role: 'menuitem',
                className: 'rlw-menu-item',
                onClick,
              },
              h('span', { className: 'rlw-menu-item-icon' }, WatchIcon()),
              h('span', { className: 'rlw-menu-item-label' }, label)),
              dialogOpen
                ? (createPortal === null
                  ? h(IntervalDialog, { sessionId, onClose: closeMenu })
                  : createPortal(
                    h(IntervalDialog, { sessionId, onClose: closeMenu }),
                    document.body,
                  ))
                : null)
          },
        ))
      },
    }
  },
})
