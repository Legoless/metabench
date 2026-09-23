# Design

## Source of truth
- Status: Active
- Last refreshed: 2026-07-11
- Primary product surfaces: landing page, documentation, benchmark and harness detail modals, report viewer.
- Evidence reviewed: `docs/src/index.css`, `docs/src/docs.css`, `docs/src/docs.tsx`, `docs/src/partials/static-top.html`, `docs/src/components/`, and `docs/src/harnesses.ts`.

## Brand
- Personality: technical, direct, measured, and slightly editorial rather than dashboard-heavy.
- Trust signals: commands copied from the real CLI, concrete file paths, explicit isolation boundaries, and restrained metric colors.
- Avoid: generic SaaS cards, decorative gradients without meaning, fake terminal chrome, and unexplained animation.

## Product goals
- Goals: help developers understand the benchmark pipeline, run a first comparison, and verify isolation assumptions quickly.
- Non-goals: replace CLI reference documentation or hide the underlying Docker and file contracts.
- Success signals: a first-time user can choose a benchmark and harness, run them, and explain what Room A and Room B contain.

## Personas and jobs
- Primary personas: developers evaluating agent harnesses, benchmark authors, and maintainers debugging runs.
- User jobs: install Metabench, run fair comparisons, author tasks, inspect costs/results, and audit trust boundaries.
- Key contexts of use: desktop documentation while working in a terminal; narrow screens for reference lookup.

## Information architecture
- Primary navigation: Start, Reference, Tutorials.
- Core routes/screens: install, prerequisites, Docker isolation, commands, tutorials, schema references, troubleshooting.
- Content hierarchy: outcome and mental model first, runnable command second, detailed contract last.

## Design principles
- Reuse the established visual grammar: lime means agent/harness activity, blue means judge/measurement, orange means cost.
- Make boundaries visible: container frames, arrows, labels, and copied-artifact callouts should explain isolation without requiring prose.
- Keep examples executable and use the smallest bundled benchmark that demonstrates the behavior.
- Tradeoffs: prefer a static, accessible diagram over animation; clarity matters more than visual density.

## Visual language
- Color: dark ink surfaces with bone text; semantic accents use existing CSS tokens only.
- Typography: Instrument Serif for page statements, Hanken Grotesk for prose, IBM Plex Mono for commands and system labels.
- Spacing/layout rhythm: 8–14px internal gaps, 18–28px card padding, and 42px section separation.
- Shape/radius/elevation: thin borders, 3–5px radii, and restrained semantic glows only on the agent surface.
- Motion: existing reveal transitions only; all information remains visible with reduced motion.
- Imagery/iconography: diagrams use text, arrows, tabs, and filesystem labels; no decorative stock imagery.

## Components
- Existing components to reuse: `DocsShell`, `PageIntro`, `CodeBlock`, `.container-tab`, `.doc-columns`, and semantic color tokens.
- New/changed components: one Docker isolation page and its static container-flow markup; one run tutorial route.
- Variants and states: Room A uses agent/lime styling; Room B uses judge/blue styling; transfer labels stay neutral.
- Token/component ownership: shared tokens remain in `docs/src/index.css`; docs-only layout lives in `docs/src/docs.css`.

## Accessibility
- Target standard: WCAG 2.1 AA for documentation content.
- Keyboard/focus behavior: navigation and links remain native anchors; diagrams do not require interaction.
- Contrast/readability: semantic colors supplement labels and borders rather than carrying meaning alone.
- Screen-reader semantics: diagrams use articles, headings, descriptive labels, and explanatory text.
- Reduced motion and sensory considerations: no required animation; existing reduced-motion behavior remains intact.

## Responsive behavior
- Supported breakpoints/devices: desktop-first documentation with the existing 840px navigation collapse and a single-column diagram below 760px.
- Layout adaptations: horizontal flows become vertical; arrows rotate with the reading direction; code blocks scroll horizontally.
- Touch/hover differences: no hover-only content or controls.

## Interaction states
- Loading: static documentation has no loading state.
- Empty: not applicable.
- Error: troubleshooting copy names the failing command and recovery action.
- Success: runnable examples state the generated result/report path.
- Disabled: not applicable.
- Offline/slow network, if applicable: documentation remains usable after assets load; benchmark diagrams require no network calls.

## Content voice
- Tone: concise, factual, and operator-oriented.
- Terminology: use harness, benchmark image, Room A, Room B, judge, declared outputs, and report consistently.
- Microcopy rules: lead with the command or result; avoid “magic,” vague safety claims, and anthropomorphic infrastructure language.

## Implementation constraints
- Framework/styling system: React 18, Vite, and repository CSS; no new dependencies.
- Design-token constraints: use the variables in `docs/src/index.css`.
- Performance constraints: static HTML/JS/CSS only; no diagram library or image payload.
- Compatibility constraints: multi-page Vite inputs need a matching HTML entry and `data-doc-page` value.
- Test/screenshot expectations: run docs typecheck/build and inspect desktop plus narrow responsive layouts before completion.

## Open questions
- [ ] Validate the new run tutorial and Docker mental model with a first-time Metabench user; refine wording if either requires source-code knowledge.
