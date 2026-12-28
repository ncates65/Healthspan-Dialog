import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractUrlCitations,
  truncateSummary,
  buildNewsItem,
  formatGeminiError,
} from './searchParser';

test('extractUrlCitations extracts deduplicated web citations from model_output steps', () => {
  const steps = [
    { type: 'google_search_call' },
    {
      type: 'model_output',
      content: [
        {
          type: 'text',
          text: 'Recent NAD+ trials show modest improvements.',
          annotations: [
            {
              type: 'url_citation',
              url: 'https://www.nature.com/articles/nad-study',
              title: 'Nature Aging NAD+ Study',
            },
            {
              type: 'url_citation',
              url: 'https://www.nature.com/articles/nad-study',
              title: 'Duplicate Link',
            },
            {
              type: 'url_citation',
              url: 'https://pubmed.ncbi.nlm.nih.gov/12345/',
            },
          ],
        },
      ],
    },
  ];

  const citations = extractUrlCitations(steps);
  assert.equal(citations.length, 2);
  assert.deepEqual(citations[0], {
    title: 'Nature Aging NAD+ Study',
    uri: 'https://www.nature.com/articles/nad-study',
  });
  assert.deepEqual(citations[1], {
    title: 'pubmed.ncbi.nlm.nih.gov',
    uri: 'https://pubmed.ncbi.nlm.nih.gov/12345/',
  });
});

test('truncateSummary preserves short text and trims long text cleanly at word boundary', () => {
  assert.equal(truncateSummary('Short summary.', 200), 'Short summary.');
  const longText = 'Longevity research '.repeat(20);
  const result = truncateSummary(longText, 60);
  assert.ok(result.endsWith('...'));
  assert.ok(result.length <= 63);
});

test('buildNewsItem creates valid NewsItem and strips invalid placeholder links', () => {
  const item = buildNewsItem(
    '  rapamycin trials  ',
    'Clinical studies continue investigating low-dose rapamycin.',
    [
      { title: 'Valid Study', uri: 'https://example.org/study' },
      { title: 'Invalid', uri: '#' },
    ],
    1700000000000,
    'test-id'
  );

  assert.equal(item.id, 'test-id');
  assert.equal(item.query, 'rapamycin trials');
  assert.equal(item.timestamp, 1700000000000);
  assert.equal(item.sources.length, 1);
  assert.equal(item.sources[0].uri, 'https://example.org/study');
});

test('formatGeminiError maps API key, quota, and 404 errors safely', () => {
  const keyErr = formatGeminiError(new Error('PERMISSION_DENIED: API_KEY_INVALID'));
  assert.equal(keyErr.status, 403);
  assert.match(keyErr.message, /Settings > Secrets/);

  const quotaErr = formatGeminiError(new Error('429 RESOURCE_EXHAUSTED'));
  assert.equal(quotaErr.status, 429);

  const notFoundErr = formatGeminiError(new Error('404 NOT_FOUND'));
  assert.equal(notFoundErr.status, 404);
});
