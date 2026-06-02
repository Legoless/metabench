import { useEffect } from "react";

// Ports the original page's scroll-reveal + staggered flow-node + count-up
// gauge behavior. Runs once after mount (when both the injected static HTML and
// the React benchmark cards are in the DOM) and cleans up its observers.
export function useRevealAndCount() {
  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      document.querySelectorAll(".reveal,.node").forEach((el) => el.classList.add("in"));
      return;
    }

    const observers: IntersectionObserver[] = [];

    // generic reveal-on-scroll
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
        });
      },
      { threshold: 0.18 },
    );
    document.querySelectorAll(".reveal").forEach((el) => io.observe(el));
    observers.push(io);

    // staggered flowchart node reveal, per phase
    document.querySelectorAll(".flowphase").forEach((phase) => {
      const nodes = [...phase.querySelectorAll<HTMLElement>(".node")];
      const pio = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            if (!e.isIntersecting) return;
            nodes.forEach((n, i) => {
              n.style.transitionDelay = i * 60 + "ms";
              n.classList.add("in");
            });
            pio.disconnect();
          });
        },
        { threshold: 0.08 },
      );
      pio.observe(phase);
      observers.push(pio);
    });

    // count-up gauges
    function animate(el: HTMLElement) {
      const to = parseFloat(el.dataset.to || "0");
      const dec = parseInt(el.dataset.dec || "0", 10);
      const pre = el.dataset.prefix || "";
      const suf = el.dataset.suffix || "";
      const dur = 1100;
      let start: number | null = null;
      function frame(t: number) {
        if (start === null) start = t;
        const p = Math.min((t - start) / dur, 1);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = pre + (to * eased).toFixed(dec) + suf;
        if (p < 1) requestAnimationFrame(frame);
        else el.textContent = pre + to.toFixed(dec) + suf;
      }
      requestAnimationFrame(frame);
    }
    const cio = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            animate(e.target as HTMLElement);
            cio.unobserve(e.target);
          }
        });
      },
      { threshold: 0.5 },
    );
    document.querySelectorAll<HTMLElement>(".count").forEach((el) => cio.observe(el));
    observers.push(cio);

    return () => observers.forEach((o) => o.disconnect());
  }, []);
}
