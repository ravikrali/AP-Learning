/** The open-book logo in white and gold; the light welcome page swaps in navy and amber. */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="6 4 52 50" fill="none" strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path stroke="var(--logo, #fff)" d="M32 50 C25.5 45 17 44 10 45.5 V22 C17 20.5 25.5 21.5 32 26.5 Z" />
      <path stroke="var(--logo, #fff)" d="M32 50 C38.5 45 47 44 54 45.5 V22 C47 20.5 38.5 21.5 32 26.5 Z" />
      <path stroke="var(--logo-top, #f2c443)" d="M22.5 15.5 L32 8.5 L41.5 15.5" />
    </svg>
  )
}
