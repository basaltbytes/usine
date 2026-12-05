import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";

import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { XIcon } from "@phosphor-icons/react";

function Sheet({ ...props }: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({ className, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-overlay transition-opacity duration-(--duration-base) ease-out-expo data-ending-style:opacity-0 data-ending-style:duration-(--duration-fast) data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

const sheetContentVariants = cva(
  "fixed z-50 flex flex-col bg-background bg-clip-padding text-sm text-foreground shadow-raised transition duration-(--duration-base) ease-out-expo data-ending-style:duration-(--duration-fast) data-ending-style:opacity-0 data-starting-style:opacity-0 data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=bottom]:data-ending-style:translate-y-[2.5rem] data-[side=bottom]:data-starting-style:translate-y-[2.5rem] data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=left]:data-ending-style:translate-x-[-2.5rem] data-[side=left]:data-starting-style:translate-x-[-2.5rem] data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=right]:data-ending-style:translate-x-[2.5rem] data-[side=right]:data-starting-style:translate-x-[2.5rem] data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=top]:data-ending-style:translate-y-[-2.5rem] data-[side=top]:data-starting-style:translate-y-[-2.5rem] data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm",
  {
    variants: {
      variant: {
        continuous: "gap-0",
        panel: "gap-0 outline-none",
        // A card inset from the window's edges, beside a page that stays usable.
        floating:
          "gap-0 rounded-xl ring-1 ring-foreground/12 outline-none data-[side=right]:top-17 data-[side=right]:right-0 data-[side=right]:bottom-0 data-[side=right]:h-auto data-[side=right]:w-full data-[side=right]:border-l-0 data-[side=right]:sm:top-17 data-[side=right]:sm:right-5 data-[side=right]:sm:bottom-5 data-[side=right]:sm:max-w-xl max-sm:rounded-none",
        tray: "rounded-t-xl",
      },
    },
  },
);

function SheetContent({
  variant,
  className,
  children,
  side = "right",
  showCloseButton = true,
  overlay = true,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
  /** Whether the page behind is dimmed; pass `false` for a sheet beside a page that stays usable. */
  overlay?: boolean;
} & VariantProps<typeof sheetContentVariants>) {
  return (
    <SheetPortal>
      {overlay && <SheetOverlay />}
      <SheetPrimitive.Popup
        data-slot="sheet-content"
        data-side={side}
        className={cn(sheetContentVariants({ variant }), className)}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            render={<Button variant="ghost" className="absolute top-4 right-4" size="icon-sm" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPortal>
  );
}

const sheetHeaderVariants = cva("flex flex-col gap-1.5 p-6", {
  variants: {
    variant: {
      detail: "gap-3 border-b px-5 pt-5 pr-20 pb-4",
      // The header of a floating sheet, clear of its two corner buttons.
      floating: "shrink-0 gap-2 px-5 pt-4 pr-24 pb-3",
    },
  },
});

function SheetHeader({
  variant,
  className,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof sheetHeaderVariants>) {
  return (
    <div
      data-slot="sheet-header"
      className={cn(sheetHeaderVariants({ variant }), className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-6", className)}
      {...props}
    />
  );
}

const sheetTitleVariants = cva("text-md font-semibold text-foreground", {
  variants: {
    variant: {
      heading: "border-b px-4 py-4 pr-14",
      // A name with a state after it, which wraps under the name.
      display: "flex flex-wrap items-center gap-x-3 gap-y-1 text-xl tracking-tight",
    },
  },
});

function SheetTitle({
  variant,
  className,
  ...props
}: SheetPrimitive.Title.Props & VariantProps<typeof sheetTitleVariants>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(sheetTitleVariants({ variant }), className)}
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
