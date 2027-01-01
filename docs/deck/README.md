# Deck: Managed Agents, enterprise readiness

A living deck that explains what Claude Managed Agents provides and what an enterprise has to bring. It gets new
slides after each phase of this evaluation.

- **PDF:** [managed-agents-enterprise-readiness.pdf](managed-agents-enterprise-readiness.pdf) (12 slides, as of Phase 1)
- **Editable deck:** a Claude artifact (private to the owner; export to PowerPoint, PDF or Google Slides from Share)
- **Source:** `deck.json` (slide order and sections), `deck.css` (shared styles), `slides/*.html` (one file per
  slide, speaker notes in `<aside>`), `phase1-architecture.png` (rendered from `../governance-architecture.svg`)

`deck.html` stitches the slides into one page for printing; the PDF is rendered from it with headless Chromium.

## Updating after a phase

1. Edit the deck in the artifact (or the slide files here), adding the phase's slides and revising the verdict slide.
2. Copy the slide files back here, regenerate `deck.html` and the PDF, and commit both.
