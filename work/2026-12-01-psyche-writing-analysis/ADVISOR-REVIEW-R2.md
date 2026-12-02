# Advisor Review R2 — quoted revision list (recorded 2026-12-01)

Source: advisor feedback relayed by the main agent for [project:psyact]
(repo `/Users/yuyuan/paper/sp_rubric`, HEAD 2c8e43d at dispatch). Recorded
verbatim-in-substance before implementation; one worker, one pass, claim
coherence across all items.

## A. Core reframe (advisor option (a), the deeper reframe)
Rename the disease from "behavioral flattening" to **expression
miscalibration** (over- AND under-expression). The two cause names survive
under the new umbrella (expression-blind supervision, static-criteria drift).
Story: PsyAct-SP cuts over-expression (API models' dominant error: Claude
36.5% excessive, Gemini 32.5%, vs PsyAct-SP 11.9%) and improves
Disclosure/Engagement, but overshoots on Affect restraint. Honest
acknowledgment required: PsyAct-SP has the most insufficient Affect ratings
of any system (26/84 vs Gemini 6, Claude 8, GPT-5.6-luna 22), and GPT's
22/84 without rubric RL means restraint is NOT unique to our feedback design
— this weakens the negative-criteria explanation unless acknowledged
(explicitly in §4.4/§5 where Affect is discussed). Update: abstract (disease
clause + honesty line about restraint), intro gap block, RW, method roadmap,
conclusion, ALL §4.2/§4.4 prose. Named-disease recycling discipline (≥4
locations) must survive the rename. Fallback if "expression miscalibration"
reads badly: coin a better term but keep the over/under two-sided
definition — never keep one-sided "flattening".

## B. Polarity numbers (dual denominator + optional direct test)
77.0% is the negative share among the 864 bank entries WITH histories (16.5%
of the 5,236-entry bank). By scoring events it is 30,606/35,265 = 86.8% —
closer to what the reward sees. Report BOTH denominators explicitly at the
current 77.0% claim site. THEN attempt the direct asymmetry test (polarity
before vs after reference checking): look for archived per-criterion/polarity
data under resource/results/ (disclosure_eval pipeline, bank snapshots); if
reconstructable, add one sentence with computed numbers; if not
reconstructable from durable artifacts, say so and skip — do not invent.

## C. Qualitative example (§4.4)
Attribute the example: state which system wrote the "emotionally charged"
reply and which wrote the "composed" one (check the paper's own Table 6 /
appendix context; the example must show OUR limitation, so attribute
honestly per what the data says).

## D. Mechanical fixes (item by item)
1. §4.2 duplicate "Both feedback ablations…" — keep one.
2. Table 10: §4.3 cites "guarded disclosure after an affirmation" and "open
   disclosure during a brief reflection" + "Appendix D lists further
   examples" — restore those rows or fix the text (rows were lost in a P3
   trim; restoring preferred if space allows).
3. Symbol collision: C_t (sampled pairs, Eq. 4 / Alg. 1) vs C^a_t (retrieved
   criteria, Eq. 5) — rename one (suggest C_k for sampled pairs or C_t^ret
   for retrieved; pick and update Eq/Alg/notation table). S in Algorithm 1
   clashes with chunks S_j — rename (e.g. R or P_s). Update the appendix
   notation table.
4. Related work: delete the redundant summary sentence after the AVP
   sentence; closing claim gets "To our knowledge"; add honest scoping that
   reference checking addresses only the static-criteria cause (not
   supervision).
5. §4.2: "validated" → "tested"; the "Reference checking further improves…"
   heading mislabels (compares full Align vs SFT start) — retitle to reflect
   the w/o-checking ablation as the isolating test.
6. §4.3: "Does the bank give useful feedback? Yes" → "How is the bank used?";
   "broad coverage" → state the actual distribution (Intent/Affect/Length =
   71.5%; Engagement 6, Avoid 2 entries — verify from the bank artifact
   before quoting).
7. Eq. 8: newly generated criteria outside the top-4 enter the bank WITHOUT
   being checked — state explicitly (one honest sentence); also one sentence
   on why only 864/5,236 entries have histories.
8. Table 2 caption: state the third criterion is rejected.
9. Layout: Table 3 MacroCE row collides into "Better" column ("shiftlower"
   in extracted text) — fix column spacing; Panel B bolding: .16057 appears
   bolded instead of .11423 — verify against the results artifact and fix;
   minus signs inconsistent (-.0040 vs −.0040) — normalize.

## E. Figures (advisory; do what is mechanically sound, defer the rest honestly)
Fig 1 labels "Insufficient supervision"/"Coarse-grained reward signals", Fig
2's e_h/e_b/"Reference reply"/Z*, and Figs 4/6 "State"/"Utterance" are stale
terms inside COMPILED figure PDFs (no sources except Fig 3's recovered
pipeline). Preferred mechanism: LaTeX overlay (white-box + new label) at the
figure-include sites — do it for Fig 1 (contradicts the new cause names) if
label geometry permits; for Fig 2/4/6 label swaps that are pure terminology,
overlay if clean, else leave and log each as FIGURE-DEFERRED with the exact
needed change. Fig 1's "illustrative example" caption tweak (option (b)) is
subsumed by reframe (a), but check the caption still reads true under the
miscalibration frame.

## Disciplines attached by the dispatcher
Every touched number verified against Table 2/6 or resource/ artifacts;
verify-before-quote for 36.5/32.5/11.9/26/6/8/22/84, 77.0/864/16.5%,
30606/35265/86.8%, 71.5%, bank per-factor counts; latexmk clean; 12pp total /
main ≤8 (tighten duplicated prose, never honesty); 0 undefined refs; do not
rename PsyAct-Dial/Align or touch placebo/frozen-bank/dagger semantics beyond
the reframe. Commit message fixed by dispatcher.
