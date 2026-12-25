-- Pictures inside a message are now all shown (Apple Mail's between paragraphs,
-- unlabelled ones). Emails saved with a picture that didn't make it into the
-- text are downloaded again when next opened.
UPDATE messages
   SET body_fetched_at = NULL
 WHERE body_fetched_at IS NOT NULL
   AND COALESCE(html_body, '') NOT LIKE '%data:image/%'
   AND (attachments_json LIKE '%"contentType":"image/%'
        OR COALESCE(html_body, '') LIKE '%cid:%');
