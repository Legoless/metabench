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

export function CodeBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const lines = text.split("\n");
  return (
    <div className="cblock">
      <button
        className="copy"
        type="button"
        onClick={() => {
          navigator.clipboard?.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        {copied ? "copied" : "copy"}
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
