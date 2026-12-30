"use client";

import { useEffect } from "react";
import { Eye, Sparkles } from "lucide-react";
import { useAgent } from "@/context/AgentContext";
import { useAuth } from "@/context/AuthContext";
import { useRouter } from "next/navigation";
import type { Product, ProductVariant } from "@/types/store";

/**
 * Product page hooks for the agent:
 *  • tells the concierge which product, colour and size the shopper is looking at
 *  • "Watch this" button (opens the concierge with this item attached)
 *  • "Notify me" link when the chosen colour has sold-out sizes
 */
export function useProductContextForAgent(product: Product, variant: ProductVariant, size: string | null) {
  const { setPageProduct } = useAgent();
  const soldOut = variant.sizes.filter((s) => s.stock === 0).map((s) => s.size);
  const soldKey = soldOut.join(",");
  useEffect(() => {
    setPageProduct({
      productId: product.id,
      title: product.title,
      colorName: variant.colorName,
      size: size ?? undefined,
      sizes: variant.sizes.map((s) => s.size),
      soldOutSizes: soldOut,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.id, product.title, variant.colorName, size, soldKey, setPageProduct]);
  useEffect(() => () => setPageProduct(null), [setPageProduct]);
}

export function WatchThisButton({ product, variant }: { product: Product; variant: ProductVariant }) {
  const { openConcierge } = useAgent();
  const { user } = useAuth();
  const router = useRouter();
  return (
    <button
      onClick={() => {
        if (!user) {
          router.push(`/login?next=${encodeURIComponent(window.location.pathname)}`);
          return;
        }
        openConcierge();
      }}
      className="mt-2 flex w-full items-center justify-center gap-2 border border-neutral-300 py-3.5 text-xs font-semibold uppercase tracking-wider hover:border-black"
      title={`Ask the concierge to watch ${product.title} in ${variant.colorName}`}
    >
      <Eye size={16} /> Watch this – price, size or stock
    </button>
  );
}

export function NotifyMeSoldOut({ variant }: { variant: ProductVariant }) {
  const { openConcierge } = useAgent();
  const { user } = useAuth();
  const router = useRouter();
  const soldOut = variant.sizes.filter((s) => s.stock === 0 && s.size !== "One Size").map((s) => s.size);
  const oneSizeOut = variant.sizes.length === 1 && variant.sizes[0].stock === 0;
  if (!soldOut.length && !oneSizeOut) return null;
  const ask = oneSizeOut ? `Tell me when the ${variant.colorName} one is back in stock` : `Tell me when size ${soldOut[0]} in ${variant.colorName} is back in stock`;
  return (
    <button
      onClick={() => {
        if (!user) {
          router.push(`/login?next=${encodeURIComponent(window.location.pathname)}`);
          return;
        }
        openConcierge({ send: ask });
      }}
      className="mt-1 flex items-center gap-1 text-xs underline underline-offset-2"
    >
      <Sparkles size={12} /> {oneSizeOut ? "Sold out – notify me when it's back" : `Size ${soldOut.join(", ")} sold out? Notify me when it's back`}
    </button>
  );
}
