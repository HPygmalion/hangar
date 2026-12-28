INSERT INTO policy_templates (name, desc, is_default, base_preset, group_by_country, auto_select, custom_rules_json, version, updated_at)
SELECT '主力均衡', '均衡规则 + 国家分组（默认模板）', 1, 'balanced', 1, 1, '[]', 1, CAST(strftime('%s','now') AS INTEGER)
WHERE NOT EXISTS (SELECT 1 FROM policy_templates);

INSERT INTO policy_templates (name, desc, is_default, base_preset, group_by_country, auto_select, custom_rules_json, version, updated_at)
SELECT '轻量精简', '仅基础规则 + 国家分组', 0, 'minimal', 1, 1, '[]', 1, CAST(strftime('%s','now') AS INTEGER)
WHERE NOT EXISTS (SELECT 1 FROM policy_templates WHERE name = '轻量精简');
