"use client"

import * as React from "react"

import { cn } from "@/lib/utils"
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"

/**
 * Right-side sheet for long forms and detail views. Short forms and confirmations stay in a Dialog.
 * Layout: fixed header, one scrolling body, footer pinned at the bottom. Full screen below 640px.
 */
const FORM_SHEET_SIZES = {
  default: "sm:max-w-xl",
  lg: "sm:max-w-3xl",
  xl: "sm:max-w-3xl lg:max-w-5xl",
} as const

type FormSheetSize = keyof typeof FORM_SHEET_SIZES

/** The button that opened the menu holding `element`, or null when `element` is not in a menu. */
function menuTrigger(element: Element | null): HTMLElement | null {
  const id = element?.closest('[role="menu"]')?.getAttribute("aria-labelledby")
  return id ? document.getElementById(id) : null
}

// A menu item that opens a sheet unmounts with its menu, so focus is often on <body> by the time the
// sheet mounts. Remember the menu's trigger while focus is in a menu; focus anywhere else forgets it.
let lastMenuTrigger: HTMLElement | null = null
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      lastMenuTrigger = menuTrigger(event.target as Element | null)
    },
    true
  )
}

function focusReturnTarget(): HTMLElement | null {
  const active = document.activeElement
  if (active instanceof HTMLElement && active !== document.body) return menuTrigger(active) ?? active
  return lastMenuTrigger
}

function FormSheetContent({
  className,
  size = "default",
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof SheetContent> & { size?: FormSheetSize }) {
  // Radix only returns focus to a trigger; sheets opened from state or from a row menu would drop focus on <body>.
  const openerRef = React.useRef<HTMLElement | null>(null)
  return (
    <SheetContent
      side="right"
      data-size={size}
      className={cn(
        "w-full gap-0 overflow-hidden p-0 sm:w-[calc(100vw-2rem)]",
        FORM_SHEET_SIZES[size],
        className
      )}
      onOpenAutoFocus={(event) => {
        openerRef.current = focusReturnTarget()
        onOpenAutoFocus?.(event)
      }}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event)
        const opener = openerRef.current
        openerRef.current = null
        if (!event.defaultPrevented && opener?.isConnected && opener !== document.body) {
          event.preventDefault()
          opener.focus()
        }
      }}
      {...props}
    />
  )
}

function FormSheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="form-sheet-header"
      className={cn("flex shrink-0 flex-col gap-1.5 border-b px-6 py-4 pr-12 text-left", className)}
      {...props}
    />
  )
}

function FormSheetTitle({ className, ...props }: React.ComponentProps<typeof SheetTitle>) {
  return (
    <SheetTitle
      className={cn("min-w-0 text-lg leading-tight font-semibold wrap-anywhere", className)}
      {...props}
    />
  )
}

function FormSheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetDescription>) {
  return <SheetDescription className={cn("break-words", className)} {...props} />
}

/** The only scroll area in the sheet. */
function FormSheetBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="form-sheet-body"
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5 [scrollbar-width:thin]",
        className
      )}
      {...props}
    />
  )
}

function FormSheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="form-sheet-footer"
      className={cn(
        "flex shrink-0 flex-col-reverse gap-2 border-t bg-background px-6 py-4 sm:flex-row sm:items-center sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

/** A form that holds the body and footer, so Enter submits and the footer stays pinned. */
function FormSheetForm({ className, ...props }: React.ComponentProps<"form">) {
  return <form className={cn("flex min-h-0 flex-1 flex-col", className)} {...props} />
}

export {
  Sheet as FormSheet,
  SheetTrigger as FormSheetTrigger,
  SheetClose as FormSheetClose,
  FormSheetContent,
  FormSheetHeader,
  FormSheetTitle,
  FormSheetDescription,
  FormSheetBody,
  FormSheetFooter,
  FormSheetForm,
}
export type { FormSheetSize }
