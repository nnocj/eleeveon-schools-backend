// Phase F: identical reserved-name policy in the corporate router and Schools.
// Keep this list synchronized with the database guard migration.
export const RESERVED_SUBDOMAINS = new Set([
  "www", "api", "schools", "learn", "downloads", "account", "accounts",
  "hub", "studio", "engine", "worlds", "zevotu", "earth", "rewire",
  "websites", "products", "applications", "developers", "docs", "support", "status",
  "admin", "auth", "mail", "smtp", "imap", "pop", "ftp",
  "cdn", "assets", "static", "media", "services", "billing", "shop",
  "store", "releases", "updates", "dashboard", "login", "about", "contact",
]);

export function normalizeSchoolSlug(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isSchoolSlug(value: unknown): boolean {
  const slug = normalizeSchoolSlug(value);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) &&
    !RESERVED_SUBDOMAINS.has(slug);
}

export function websiteDomainError(
  slugValue: unknown,
  customValue: unknown = "",
  rootDomain = "eleeveon.com",
): string | null {
  const slug = normalizeSchoolSlug(slugValue);
  if (RESERVED_SUBDOMAINS.has(slug)) return "This subdomain is reserved by Eleeveon. Choose another school subdomain.";
  if (!isSchoolSlug(slug)) return "Enter a valid school subdomain (1–63 letters, numbers or hyphens; no leading or trailing hyphen).";
  const custom = typeof customValue === "string" ? customValue.trim().toLowerCase().replace(/\.+$/, "") : "";
  const roots = new Set(["eleeveon.com", rootDomain.trim().toLowerCase().replace(/\.+$/, "")]);
  for (const root of roots) {
    if (root && (custom === root || custom.endsWith("." + root))) {
      return "Use the Eleeveon subdomain field for Eleeveon addresses. A custom domain must be outside the Eleeveon domain.";
    }
  }
  return null;
}
