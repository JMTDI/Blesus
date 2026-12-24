// Shared frame for the server's own pages.

import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export function Page({ title, narrow, children }: { title: string; narrow?: boolean; children: ReactNode }) {
  return (
    <div className="h-screen overflow-y-auto bg-base px-4 py-10">
      <main className={cn("mx-auto flex flex-col gap-6", narrow ? "max-w-sm" : "max-w-3xl")}>
        <header className="flex items-center justify-between gap-3">
          <h1 className="text-[20px] font-semibold text-primary">{title}</h1>
          {!narrow && (
            <a href="/" className="text-[13px] text-secondary hover:text-primary">
              ← Back to mail
            </a>
          )}
        </header>
        {children}
      </main>
    </div>
  );
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-soft bg-raised p-5 flex flex-col gap-4">
      <h2 className="text-[14px] font-semibold text-primary">{title}</h2>
      {children}
    </section>
  );
}

export function megabytes(bytes: number): string {
  return bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function when(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toLocaleString() : "never";
}
