import * as React from "react"

/** The button that opened the menu holding `element`, or null when `element` is not in a menu. */
function menuTrigger(element: Element | null): HTMLElement | null {
  const id = element?.closest('[role="menu"]')?.getAttribute("aria-labelledby")
  return id ? document.getElementById(id) : null
}

// A menu item that opens a dialog unmounts with its menu, so focus is often on <body> by the time the
// dialog mounts. Remember the menu's trigger while focus is in a menu; focus anywhere else forgets it.
let lastMenuTrigger: HTMLElement | null = null
// What had focus before it first moved into a dialog. Radix skips onOpenAutoFocus when an `autoFocus` field
// already took focus, so the opener of those dialogs is only known from this move.
const openers = new WeakMap<Element, HTMLElement>()
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target as Element | null
      const from = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null
      const opener = from ? (menuTrigger(from) ?? from) : lastMenuTrigger
      const dialog = target?.closest('[role="dialog"], [role="alertdialog"]')
      if (dialog && opener && !dialog.contains(opener) && !openers.has(dialog)) openers.set(dialog, opener)
      lastMenuTrigger = menuTrigger(target)
    },
    true
  )
}

function focusReturnTarget(): HTMLElement | null {
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active === document.body) return lastMenuTrigger
  return menuTrigger(active) ?? active
}

type AutoFocusHandlers = {
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
}

/**
 * Radix returns focus only to a Trigger. Dialogs and sheets opened from state (a plain button, a row menu, a
 * shortcut) would drop focus on <body> when they close, so remember what had focus when they opened.
 */
export function useFocusReturn({ onOpenAutoFocus, onCloseAutoFocus }: AutoFocusHandlers): Required<AutoFocusHandlers> {
  const openerRef = React.useRef<HTMLElement | null>(null)
  return {
    onOpenAutoFocus: (event) => {
      openerRef.current = focusReturnTarget()
      onOpenAutoFocus?.(event)
    },
    onCloseAutoFocus: (event) => {
      onCloseAutoFocus?.(event)
      const opener = openerRef.current ?? openers.get(event.target as Element)
      openerRef.current = null
      if (!event.defaultPrevented && opener?.isConnected && opener !== document.body) {
        event.preventDefault()
        opener.focus()
      } else if (!event.defaultPrevented && opener && !opener.isConnected && document.activeElement === document.body) {
        // The opener was in the row this dialog deleted: stay in the page instead of starting over at the top.
        event.preventDefault()
        document.querySelector<HTMLElement>("main[tabindex]")?.focus({ preventScroll: true })
      }
    },
  }
}
