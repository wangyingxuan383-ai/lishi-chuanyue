-- 输入缓存命中 token 数（R44 G3）：服务报回前缀缓存命中时记录，未报或旧记录为 NULL。
ALTER TABLE usage ADD COLUMN cached_tokens INTEGER;
