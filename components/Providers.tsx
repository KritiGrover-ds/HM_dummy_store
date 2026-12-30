"use client";

import type { ReactNode } from "react";
import { AuthProvider } from "@/context/AuthContext";
import { CartProvider } from "@/context/CartContext";
import { AgentProvider } from "@/context/AgentContext";
import ConciergeWidget from "./agent/ConciergeWidget";
import Navbar from "./Navbar";
import CartDrawer from "./CartDrawer";
import Footer from "./Footer";

export default function Providers({ children }: { children: ReactNode }) {
  return (
    <AuthProvider>
      <CartProvider>
        <AgentProvider>
          <Navbar />
          <main className="min-h-[60vh]">{children}</main>
          <CartDrawer />
          <ConciergeWidget />
          <Footer />
        </AgentProvider>
      </CartProvider>
    </AuthProvider>
  );
}
