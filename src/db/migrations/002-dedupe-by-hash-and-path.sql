-- schema.sql's CREATE UNIQUE INDEX IF NOT EXISTS creates the new, narrower
-- idx_images_product_hash_path index fine even while the old one still
-- exists (it's a different name), but the OLD idx_images_product_hash
-- index — unique on (product_id, source_hash) alone — stays in place and
-- would keep rejecting a second distinctly-named image with the same bytes.
-- It must be dropped explicitly for existing tenant databases to pick up
-- the new behaviour. See schema.sql's own comment for why.
DROP INDEX IF EXISTS idx_images_product_hash;
