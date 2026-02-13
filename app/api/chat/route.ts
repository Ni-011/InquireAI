import { NextRequest, NextResponse } from 'next/server';
import { verifyToken, checkSearchLimit, incrementSearchCount } from '@/lib/auth';

// Model configuration — gemini-3-flash-preview works on the free tier,
// gemini-3-pro-preview requires a paid plan.
const PRIMARY_MODEL = 'gemini-3-flash-preview';
const FALLBACK_MODEL = 'gemini-3-pro-preview'; // Only works with paid plan

// Simple in-memory rate limiter to space out requests
let lastRequestTime = 0;
const MIN_REQUEST_GAP_MS = 1500; // Minimum 1.5s between Gemini API calls

async function searchGoogle(query: string, apiKey: string, searchEngineId: string, numResults: number = 5) {
  try {
    const url = `https://www.googleapis.com/customsearch/v1?key=${apiKey}&cx=${searchEngineId}&q=${encodeURIComponent(query)}&num=${numResults}`;
    const response = await fetch(url);

    if (!response.ok) {
      return [];
    }

    const data = await response.json();
    return data.items || [];
  } catch (error) {
    console.error('Search error:', error);
    return [];
  }
}

async function callGemini(
  prompt: string,
  apiKey: string,
  model: string = PRIMARY_MODEL,
  retries: number = 0
): Promise<string | null> {
  const maxRetries = 3;

  // Proactively space out requests to avoid hitting per-minute limits
  const now = Date.now();
  const timeSinceLastRequest = now - lastRequestTime;
  if (timeSinceLastRequest < MIN_REQUEST_GAP_MS) {
    await new Promise(resolve => setTimeout(resolve, MIN_REQUEST_GAP_MS - timeSinceLastRequest));
  }
  lastRequestTime = Date.now();

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }]
        }),
      }
    );

    // Handle rate limiting with retry + fallback logic
    if (response.status === 429) {
      // Parse the retry delay from the API response if available
      const errorData = await response.json().catch(() => null);
      const retryInfo = errorData?.error?.details?.find(
        (d: any) => d['@type']?.includes('RetryInfo')
      );
      const apiRetryDelay = retryInfo?.retryDelay
        ? parseFloat(retryInfo.retryDelay) * 1000
        : null;

      if (retries < maxRetries) {
        // Use the API-suggested delay or exponential backoff
        const delay = apiRetryDelay || (2000 * Math.pow(2, retries));
        console.log(`Rate limited on ${model}. Retrying after ${delay}ms... (attempt ${retries + 1}/${maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, delay));
        return callGemini(prompt, apiKey, model, retries + 1);
      }

      // If primary model exhausted retries, try fallback (only if not already on fallback)
      if (model !== FALLBACK_MODEL) {
        console.log(`Model ${model} rate limited. Trying fallback: ${FALLBACK_MODEL}`);
        return callGemini(prompt, apiKey, FALLBACK_MODEL, 0);
      }

      const error: any = new Error('Gemini API rate limit exceeded. Please try again in a few moments.');
      error.statusCode = 429;
      throw error;
    }

    if (!response.ok) {
      const error: any = new Error(`Gemini API error: ${response.statusText}`);
      error.statusCode = response.status;
      throw error;
    }

    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || null;
  } catch (error) {
    console.error('Gemini error:', error);
    throw error;
  }
}

/**
 * Generates search queries locally from the user's message.
 * This avoids an extra Gemini API call just to produce search terms.
 */
function generateSearchQueries(message: string, year: number, isDeepSearch: boolean): string[] {
  const cleaned = message.replace(/[?!.,'"]/g, '').trim();
  const queries: string[] = [cleaned];

  // Add a time-scoped version
  queries.push(`${cleaned} ${year}`);

  // Add "latest" variant for freshness
  queries.push(`latest ${cleaned}`);

  if (isDeepSearch) {
    // Deep search gets more query variations
    queries.push(`${cleaned} analysis`);
    queries.push(`${cleaned} explained in detail`);
  }

  // Deduplicate and limit
  return [...new Set(queries)].slice(0, isDeepSearch ? 5 : 3);
}

export async function POST(request: NextRequest) {
  try {
    const { message, isGuest, isDeepSearch } = await request.json();
    if (!message) {
      return NextResponse.json({ error: 'Message is required' }, { status: 400 });
    }

    let user = null;
    let remainingSearches = 0;

    if (!isGuest) {
      // Auth check for logged-in users
      const authHeader = request.headers.get('authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
      }

      const token = authHeader.substring(7);
      user = verifyToken(token);
      if (!user) {
        return NextResponse.json({ error: 'Invalid token' }, { status: 401 });
      }

      // Check search limit for logged-in users
      const limitCheck = await checkSearchLimit(user.id);
      if (!limitCheck.canSearch) {
        return NextResponse.json({
          error: `Daily search limit reached (7/7). Try again tomorrow!`,
          remaining: 0
        }, { status: 429 });
      }
      remainingSearches = limitCheck.remaining;
    }

    // Get API keys
    const apiKey = process.env.GEMINI_API_KEY;
    const searchApiKey = process.env.SEARCH_API_KEY;
    const searchEngineId = process.env.SEARCH_ENGINE_ID || 'f1e246445d02d4e5c';

    if (!apiKey || !searchApiKey) {
      return NextResponse.json({ error: 'API keys not configured' }, { status: 500 });
    }

    // Enhanced date/time context
    const now = new Date();
    const currentDateTime = {
      readable: now.toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      }),
      time: now.toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        timeZoneName: 'short'
      }),
      year: now.getFullYear()
    };

    // Generate search queries locally — no Gemini API call needed for this
    const queries = generateSearchQueries(message, currentDateTime.year, isDeepSearch);

    // Perform searches with more results per query
    const allResults = [];
    for (const query of queries) {
      const results = await searchGoogle(query, searchApiKey, searchEngineId, isDeepSearch ? 15 : 10);
      if (results.length > 0) {
        allResults.push(...results.slice(0, isDeepSearch ? 10 : 8));
      }
    }

    // Build search context
    const searchContext = allResults.map((result, index) =>
      `[${index + 1}] ${result.title}\n${result.snippet}\nSource: ${result.link}\n`
    ).join('\n');

    // Generate final response with enhanced context
    const finalPrompt = isDeepSearch
      ? `Current date: ${currentDateTime.readable}, ${currentDateTime.time}

Request: "${message}"

Search Results:
${searchContext}

Provide a comprehensive research report with Executive Summary, Current Status, Analysis, Key Findings, and Conclusion. Prioritize recent information and cite sources using [number] format.`
      : `Current date: ${currentDateTime.readable}, ${currentDateTime.time}

Question: "${message}"

Search Results:
${searchContext}

Provide a comprehensive answer prioritizing recent information. For news/events, emphasize current developments. Cite sources using [number] format and be specific about timing.`;

    const finalResponse = await callGemini(finalPrompt, apiKey);
    if (!finalResponse) throw new Error('Failed to generate response');

    // Increment search count after successful search (only for logged-in users)
    if (user) {
      await incrementSearchCount(user.id);
      const updatedLimit = await checkSearchLimit(user.id);
      remainingSearches = updatedLimit.remaining;
    }

    return NextResponse.json({
      response: finalResponse,
      searchResults: allResults.slice(0, isDeepSearch ? 20 : 12),
      searchQueries: queries,
      searchesRemaining: user ? remainingSearches : undefined
    });

  } catch (error) {
    console.error('Chat API error:', error);

    // Handle rate limiting errors specifically
    if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 429) {
      return NextResponse.json(
        {
          error: error instanceof Error ? error.message : 'Rate limit exceeded. Please try again in a few moments.',
          rateLimited: true
        },
        { status: 429 }
      );
    }

    return NextResponse.json(
      { error: 'Failed to process request: ' + (error instanceof Error ? error.message : 'Unknown error') },
      { status: 500 }
    );
  }
}