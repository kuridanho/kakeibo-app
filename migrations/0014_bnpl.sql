-- 後払い(Paidy、メルカードの定額払い)を借入から分ける。計算は借入と同じで、表示と合計だけを分ける。
-- 2026-12-23 理空さんの決定。借入として登録してあった Paidy と SRS-X33(メルカードの定額払い)を移す
UPDATE accounts SET kind = 'bnpl' WHERE type = 'liability' AND kind = 'loan' AND name IN ('Paidy', 'SRS-X33', 'メルカード定額払い');
