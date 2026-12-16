- A reply of thinking beside empty text is no longer stored, as a reply of
  thinking alone already isn't. The next requests dropped the empty text and
  carried an assistant turn of nothing but thinking, which users report the
  API refuses. An empty text block that carries a provider's item still
  counts as content.
