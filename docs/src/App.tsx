import staticTop from "./partials/static-top.html?raw";
import footerHtml from "./partials/footer.html?raw";
import { Benchmarks } from "./components/Benchmarks";
import { HarnessExamples } from "./components/HarnessExamples";
import { SampleReports } from "./components/SampleReports";
import { useRevealAndCount } from "./hooks/useRevealAndCount";

// The header → adapters sections and the footer are the original hand-tuned
// design, injected verbatim so there is zero visual drift. Harness examples and
// benchmarks are React because they are the live, data-driven sections.
export default function App() {
  useRevealAndCount();
  return (
    <>
      <div dangerouslySetInnerHTML={{ __html: staticTop }} />
      <SampleReports />
      <HarnessExamples />
      <Benchmarks />
      <div dangerouslySetInnerHTML={{ __html: footerHtml }} />
    </>
  );
}
