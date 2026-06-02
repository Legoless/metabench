import staticTop from "./partials/static-top.html?raw";
import footerHtml from "./partials/footer.html?raw";
import { Benchmarks } from "./components/Benchmarks";
import { useRevealAndCount } from "./hooks/useRevealAndCount";

// The header → adapters sections and the footer are the original hand-tuned
// design, injected verbatim so there is zero visual drift. Only the benchmarks
// section + detail modal are React (they are the live, data-driven part).
export default function App() {
  useRevealAndCount();
  return (
    <>
      <div dangerouslySetInnerHTML={{ __html: staticTop }} />
      <Benchmarks />
      <div dangerouslySetInnerHTML={{ __html: footerHtml }} />
    </>
  );
}
