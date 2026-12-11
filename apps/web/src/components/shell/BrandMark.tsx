export const BRAND_NAME = "Echo Glass"; // i18n-ignore: business name

/** Echo Glass Operations: a glass pane and its reflection. */
export function BrandMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect x="3" y="1" width="26" height="30" rx="5" fill="#123D52" />
      <path d="M10 17 19 8M13 24l9-9" stroke="#A0EFEA" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** Mark and name together, for the sidebar and sign-in pages. */
export function BrandLockup({ size = 28 }: { size?: number }) {
  return (
    <>
      <BrandMark size={size} />
      <span className="brand-name">{BRAND_NAME}</span>
    </>
  );
}
