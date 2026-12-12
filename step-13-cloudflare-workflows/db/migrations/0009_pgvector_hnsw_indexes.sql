CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_search_fts
  ON public.products
  USING gin (to_tsvector('simple', sku || ' ' || name || ' ' || COALESCE(description, '')));
