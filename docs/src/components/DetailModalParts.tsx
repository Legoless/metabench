import { Fragment, useState, type ReactNode } from "react";

export function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="msec">
      <div className="mlbl">{label}</div>
      {children}
    </div>
  );
}

export function Facts({ facts }: { facts: [string, string][] }) {
  return (
    <div className="facts">
      {facts.map(([k, v], i) => (
        <Fragment key={i}>
          <div className="fk">{k}</div>
          <div className="fv">{v}</div>
        </Fragment>
      ))}
    </div>
  );
}

// Clipboard glyph for copy buttons; swaps to a check on success. Inherits color
// via `currentColor` so the button's hover/copied states drive it.
export function CopyIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

export function CodeBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const lines = text.split("\n");
  return (
    <div className="cblock">
      <button
        className={"copy" + (copied ? " copied" : "")}
        type="button"
        aria-label={copied ? "Copied" : "Copy"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => {
          navigator.clipboard?.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
      <pre>
        {lines.map((line, i) => (
          <span key={i} className={line.trimStart().startsWith("#") ? "cm" : undefined}>
            {line + (i < lines.length - 1 ? "\n" : "")}
          </span>
        ))}
      </pre>
    </div>
  );
}
