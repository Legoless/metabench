import staticTop from "./partials/static-top.html?raw";
import footerHtml from "./partials/footer.html?raw";
import { Benchmarks } from "./components/Benchmarks";
import { HarnessExamples } from "./components/HarnessExamples";
import { OutputSection } from "./components/OutputSection";
import { SampleReports } from "./components/SampleReports";
import { useRevealAndCount } from "./hooks/useRevealAndCount";

// The hero → adapters sections and the footer are the original hand-tuned
// design, injected verbatim. Harness examples, benchmarks, and output are React
// because they are the live, data-driven sections.
export default function App() {
  useRevealAndCount();
  return (
    <>
      <div dangerouslySetInnerHTML={{ __html: staticTop }} />
      <HarnessExamples />
      <Benchmarks />
      <OutputSection />
      <SampleReports />
      <div dangerouslySetInnerHTML={{ __html: footerHtml }} />
    </>
  );
}
