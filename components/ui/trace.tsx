"use client"

// Trace: a list of agent steps, one line each (icon, title, optional
// description and status). Modelled on shadcn's Trace primitive (radix
// variant): a line can expand (TraceCollapsible) or trigger a Sheet; lines
// nest to any depth. Status is also written in the title text, never colour
// alone; the running shimmer stops under prefers-reduced-motion.
import * as React from "react"
import { ChevronRightIcon } from "lucide-react"
import { Collapsible as CollapsiblePrimitive } from "radix-ui"
import { cn } from "@/lib/utils"

export type TraceStatus = "running" | "error" | "pending"

function Trace({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="trace" className={cn("flex min-w-0 flex-col gap-0.5 text-[13px]", className)} {...props} />
}

function TraceLine({
  className,
  status,
  ...props
}: React.ComponentProps<"span"> & { status?: TraceStatus }) {
  return (
    <span
      data-slot="trace-line"
      data-status={status}
      className={cn(
        "group/trace-line flex min-h-7 min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-muted-foreground",
        status === "error" && "text-destructive",
        status === "pending" && "opacity-70",
        className,
      )}
      {...props}
    />
  )
}

function TraceIcon({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      aria-hidden
      data-slot="trace-icon"
      className={cn("flex size-4 shrink-0 items-center justify-center [&_svg]:size-3.5", className)}
      {...props}
    />
  )
}

function TraceTitle({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-title"
      className={cn(
        "min-w-0 truncate text-foreground/85",
        "group-data-[status=running]/trace-line:animate-pulse motion-reduce:animate-none group-data-[status=error]/trace-line:text-destructive",
        className,
      )}
      {...props}
    />
  )
}

function TraceDescription({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="trace-description"
      className={cn("shrink-0 text-muted-foreground text-xs tabular-nums", className)}
      {...props}
    />
  )
}

function TraceCollapsible({ className, ...props }: React.ComponentProps<typeof CollapsiblePrimitive.Root>) {
  return <CollapsiblePrimitive.Root data-slot="trace-collapsible" className={cn("group/trace min-w-0", className)} {...props} />
}

function TraceCollapsibleTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.Trigger>) {
  return (
    <CollapsiblePrimitive.Trigger
      data-slot="trace-collapsible-trigger"
      className={cn(
        "group/trace-trigger flex w-full min-w-0 items-center rounded-md text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50",
        "[&>[data-slot=trace-line]]:flex-1",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon
        aria-hidden
        className="mr-1.5 size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/trace-trigger:rotate-90"
      />
    </CollapsiblePrimitive.Trigger>
  )
}

function TraceCollapsibleContent({
  className,
  keepMounted = false,
  ...props
}: React.ComponentProps<typeof CollapsiblePrimitive.Content> & { keepMounted?: boolean }) {
  return (
    <CollapsiblePrimitive.Content
      data-slot="trace-collapsible-content"
      forceMount={keepMounted ? true : undefined}
      className={cn(
        "ml-[13px] min-w-0 border-l pl-2.5 text-muted-foreground data-[state=closed]:hidden",
        className,
      )}
      {...props}
    />
  )
}

export {
  Trace,
  TraceLine,
  TraceIcon,
  TraceTitle,
  TraceDescription,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
}
