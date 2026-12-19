import type { ReactNode } from "react";

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isWebLink(href: string): boolean {
  if (/^mailto:/i.test(href)) return true;
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    const target = new URL(href);
    if (typeof window === "undefined") return true;
    const current = window.location;
    const appOrigin = target.origin === current.origin || (
      loopback.has(target.hostname) && loopback.has(current.hostname) &&
      target.port === current.port && target.protocol === current.protocol
    );
    // The workbench has a single page. Other paths on its origin are not web destinations.
    return !appOrigin || target.pathname === "/";
  } catch {
    return false;
  }
}

export function MarkdownLink({ href, title, children }: { href?: string; title?: string; children?: ReactNode }) {
  return href && isWebLink(href)
    ? <a href={href} title={title} target="_blank" rel="noreferrer noopener">{children}</a>
    : <span title={title ?? href}>{children}</span>;
}
