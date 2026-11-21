# WeChat bill → WPS ledger reconciliation (记账本2026 / 流水-钧), 2026-11-21

- Dispatch: `wps-bill-1121-x1` (background subagent, dispatch guard enforced via `DISPATCHED_BY`).
- Bill: `~/.pi/agent/inbox/2026-11-21T092952.904Z-微信支付账单流水文件(20261021-20261121)_20261121172832.xlsx`,
  window 2026-10-21 → 2026-11-21, 150 records (141 支出 ¥5198.24, 9 收入 ¥2269.50).
- Workbook: https://www.kdocs.cn/l/cq3dTFaDBwWe, sheet resolved BY NAME → 流水-钧 (idx 5).

## Counts
- parsed: 150
- written to 流水-钧: **45** (rows 1260–1304, ¥3851.70), appended at true tail 1259 → 1304; per-row read-back verify + one `save()` + independent post-save read-back: 45/45 verified, total matches.
- skipped-duplicate (already in sheet from Nov-13 backfill): 96
- income not written: 9 (¥2269.50 — 妈妈 2000, 廖博林 157+20.5, 刘轩 50+20+13.5+3.5, 刘驰 2; ledger tracks expense-only, 收入-钧 sheet is an empty template)
- ambiguous-unwritten: 0

## Category mapping for written rows (sheet vocabulary from 分类设置)
- Established conventions followed: 新佳宜/洪顺/面包哥→零食; 麦当劳/肯德基/汉堡王/美团团购/中南大学/后湖店/内蒙烧麦→外出就餐; 瑞幸(美团)→咖啡; 蜜雪冰城/书亦→奶茶; 滴滴→交通出行/打车; iCloud→软件订阅; 网易云→会员订阅; 钱大妈→买菜; 悦信互动先购后付→零食 note `先购后付-智云智慧零售` (matches rows 1251/1254 precedent).
- Guessed (no precedent in sheet, user may recategorize): 拼多多 ×5 + 淘宝 117 → 居住日用/日用品; 乐尔乐 1.5 → 日用品; 初见SALON 30 → 服饰个护/美发; 刘驰/刘轩转账 → 人情家庭/礼物红包; 梁阿姨(房东) 3000 → 居住日用/日常住宿 note `房租(梁阿姨)`; 卡卡 12 → 餐饮饮食/零食; 湖南润丰售货机 5 → 餐饮饮食/饮料 (precedent row 1166 饮料 16).

## Anomalies / notes
1. Sheet tail moved between reads (1260 → 1259): one row above ~1214 was deleted mid-session (user editing live or WPS sync). Aborted first write attempt, re-read fresh, re-ran diff against current state — identical 45-entry set; only start row shifted. No corruption.
2. In-window sheet rows with no bill counterpart (extras, NOT touched): 10-24 14.4 (r1181), 10-25 8.5 (r1183), 10-26 32.9 (r1190), 10-27 9.4 (r1196) — user's own manual entries or non-WeChat spend.
3. Pre-existing oddities observed, not modified: 10-21 润丰售货机 3 recorded as 水电 (r1161); 悦信 1.98s in Oct recorded as 水电 (r1162/1165/1173/1188/1193) vs 零食 in Nov — inconsistent history, left as-is.
4. No 记账日报/notification noise in this bill; no 先享后付 service notices; no 科研补贴/轩 entries — full bill attributed to 钧.
5. Nov 13 gap: bill has no 11-07 entries; sheet row 46333 (Nov 7) also empty — consistent.

## Artifacts
- Plan/snapshot: /tmp/wps-bill-1121/{snapshot_liushuijun_1140_1263.json, fresh_1100_1300.json, plan.json, write_batch.py, write_result.json}
- Writer: guarded custom batch script (per-row write + read-back; timeout → wait → re-read-decide; single save).
