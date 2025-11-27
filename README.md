# Excel Web-Scrape Chatbot (Vercel Ready)

This project is a ready-to-deploy Vercel project that:
- Loads a multi-sheet Excel at `data/topics.xlsx`
- Builds semantic embeddings for each row (MiniLM via HuggingFace inference)
- Performs semantic search for user questions
- Fetches webpage content for matched rows (HTML extraction)
- Performs chunked summarization using HuggingFace models
- Answers user questions using a QA model
- Falls back to a general LLM if no good match is found

How to deploy:
1. `zip` this folder and deploy on Vercel, or push to a Git repo and import into Vercel.
2. Ensure `data/topics.xlsx` contains your rows (sample file provided).
3. Deploy — first request might be slower as embeddings are built.

Notes:
- Uses public HuggingFace inference endpoints (rate-limited).
- Some sites may block scraping or require JS — those will return `scrape_ok:false`.
