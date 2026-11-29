# Databases get named views, a files property and arithmetic formulas

## Status

Accepted on 2026-11-29. Supersedes §5 and §6 of [ADR-0078](0078-databases-are-pages-with-properties.md). The rest of ADR-0078 stands, including §2: a Database belongs to one page, and is never shown as a linked view on another page. Decided in the 2026-11-29 grilling on ticket dark.tide (Decisions D-0102, D-0107 and D-0108).

## Context

ADR-0078 shipped Databases with one table view per block. It ruled formula and files properties out, made board the first follow-up and held named views back longest. Then an agent rebuilt a real Notion planning page, a kitchen project with a 33-row components database, and hit those limits at once:

- The page needed the same database shown several times, filtered differently ("Worktops", "Sinks", "Decided").
- It needed a photo column, a board, and price × quantity with a total.

The product rule since then is to follow Notion where that makes sense (D-0102).

## Decision

1. **A Database has one or more named Views.** Each View has its own layout, sort, filters, hidden columns, column order, widths, grouping and column totals.
   - Each database block on the holding page shows one View. Two blocks of the same Database on that page can show different Views.
   - The Markdown marker names the View it projects.
   - The single view each Database has today becomes its first View.
   - Views stay inside the holding page; this is not a linked view on another page.
2. **Layouts are table, board and gallery.**
   - A board groups rows by a select property, and moving a card sets that property.
   - A gallery shows one card per row, with a cover from a files property.
   - A table can group rows.
3. **A files property** holds one or more uploaded files per row. Exponential stores its own copy, the same way page images are stored.
4. **A formula property computes a number from number (or formula) properties of the same row** with `+ − × ÷` and parentheses. It's read-only and recomputed when its inputs change.
   - Rollups are out, and so are formulas that read other rows, other databases or native entities, and text, date or logic functions.
   - Column totals (sum, average, count, minimum, maximum) are a View setting, not a formula.
5. **Build order:** named Views, files, board with grouping, gallery, formulas with totals. Views come first because board and gallery are View layouts. Files come before gallery because a gallery needs pictures.

## Considered options

- **Keep ADR-0078 §5–6** (board first, no named views, no formulas or files). Rejected: it fails the Notion page that motivated Databases in the first place.
- **Views, layouts and files, but no formulas.** Rejected: price × quantity with a total is the most common reason a planning table exists. Limiting formulas to same-row arithmetic keeps out what ADR-0078 actually feared, a block that turns into an application: rollups, cross-row references and a function library.

## Consequences

- The existing requirement row "save sort, filters, hidden columns and column order on the block, one view per block" is superseded.
- The `database.*` procedures, CLI and MCP gain View operations in the same release as the UI (ADR-0016).
- Formula values are computed, never written through the write API.
