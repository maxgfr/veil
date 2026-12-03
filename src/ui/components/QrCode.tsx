/** QR code drawn as SVG elements (no innerHTML: Trusted Types stay strict). */
import type { JSX } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { encode } from "uqr";

export function QrCode(props: { value: string; label: string; size?: number }): JSX.Element {
  const path = useMemo(() => {
    const { data, size } = encode(props.value, {
      ecc: props.value.length > 600 ? "L" : "M",
      border: 2,
    });
    let d = "";
    for (let y = 0; y < size; y++) {
      const row = data[y] ?? [];
      for (let x = 0; x < size; x++) if (row[x]) d += `M${x} ${y}h1v1h-1z`;
    }
    return { d, size };
  }, [props.value]);
  return (
    <svg
      class="qr"
      viewBox={`0 0 ${path.size} ${path.size}`}
      width={props.size ?? 220}
      height={props.size ?? 220}
      role="img"
      aria-label={props.label}
      shape-rendering="crispEdges"
    >
      <rect width={path.size} height={path.size} fill="#fff" />
      <path d={path.d} fill="#000" />
    </svg>
  );
}

/**
 * A code too long for one QR code, shown as a loop of QR codes the scanner
 * collects part by part (in any order, see ManualParts).
 */
export function QrSequence(props: {
  parts: readonly string[];
  label: string;
  size?: number;
  intervalMs?: number;
}): JSX.Element {
  const [i, setI] = useState(0);
  useEffect(() => {
    setI(0);
    const timer = setInterval(
      () => setI((n) => (n + 1) % props.parts.length),
      props.intervalMs ?? 500,
    );
    return () => clearInterval(timer);
  }, [props.parts]);
  const n = props.parts.length;
  const index = i % n;
  return (
    <div class="stack-sm">
      <QrCode
        value={props.parts[index] ?? ""}
        label={`${props.label}, part ${index + 1} of ${n}`}
        {...(props.size ? { size: props.size } : {})}
      />
      <span class="muted">
        Part {index + 1} of {n}: keep the camera on it until every part is read.
      </span>
    </div>
  );
}
