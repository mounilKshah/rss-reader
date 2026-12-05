  Each curl command below uses literal URLs (http://localhost:8080/...), literal headers (dev-secret-token), and standard flags (--request, --header, --
  data) with no shell variables or pipes, so you can paste any block directly into Postman → Import or run it in a terminal.
  First, start the server from server/ (cmd/server/main.go):

    cd server
    unset GOROOT
    RSS_API_TOKEN="dev-secret-token" PORT="8080" DB_PATH="./data/rss.db" PWA_ORIGIN="http://localhost:5173" go run ./cmd/server
  ──────
  1. Health Check (200 OK, no auth required)
    curl --request GET 'http://localhost:8080/healthz'
  ──────
  2. Auth Check (401 Unauthorized)

  Missing token:
    curl --request GET 'http://localhost:8080/api/feeds'
  Wrong token:
    curl --request GET 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer wrong-token'
  ──────
  3. CORS Preflight Check (204 No Content vs 403 Forbidden)
  Allowed PWA_ORIGIN:
    curl --request OPTIONS 'http://localhost:8080/api/feeds' \
      --header 'Origin: http://localhost:5173' \
      --header 'Access-Control-Request-Method: POST'

  Disallowed origin:
    curl --request OPTIONS 'http://localhost:8080/api/feeds' \
      --header 'Origin: https://evil.example.com' \
      --header 'Access-Control-Request-Method: POST'
  ──────
  4. Subscribe to Sample XML Feeds (201 Created, 409 Conflict if already added)
  Sample feed 1 (https://tdd.cat/rss.xml):
    curl --request POST 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token' \
      --header 'Content-Type: application/json' \
      --data '{"url": "https://tdd.cat/rss.xml"}'
  Sample feed 2 (https://arpitbhayani.me/rss.xml):
    curl --request POST 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token' \
      --header 'Content-Type: application/json' \
      --data '{"url": "https://arpitbhayani.me/rss.xml"}'
  ──────
  5. SSRF & URL Validation Checks (400 Bad Request)

  Loopback address blocked:

    curl --request POST 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token' \
      --header 'Content-Type: application/json' \
      --data '{"url": "http://127.0.0.1:8080/rss.xml"}'
  Cloud metadata / link-local IP blocked:
    curl --request POST 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token' \
      --header 'Content-Type: application/json' \
      --data '{"url": "http://169.254.169.254/latest/meta-data/"}'
  Non-HTTP(S) scheme blocked:

    curl --request POST 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token' \
      --header 'Content-Type: application/json' \
      --data '{"url": "file:///etc/passwd"}'
  ──────
  6. List Subscribed Feeds (200 OK)

    curl --request GET 'http://localhost:8080/api/feeds' \
      --header 'Authorization: Bearer dev-secret-token'
  ──────
  7. List Ingested Articles & Incremental Sync (200 OK)

  Initial fetch (up to 10 articles):

    curl --request GET 'http://localhost:8080/api/articles?since=0&limit=10' \
      --header 'Authorization: Bearer dev-secret-token'

  Incremental fetch (replace 1764320000000 with the highest fetchedAt from the previous response):

    curl --request GET 'http://localhost:8080/api/articles?since=1764320000000&limit=100' \
      --header 'Authorization: Bearer dev-secret-token'
  ──────
  8. Force Background Poll of All Feeds (202 Accepted)

    curl --request POST 'http://localhost:8080/api/feeds/refresh' \
      --header 'Authorization: Bearer dev-secret-token'
  ──────
  9. Unsubscribe / Delete a Feed (204 No Content, 404 Not Found if missing)

  Replace REPLACE_WITH_FEED_ID with the "id" returned by POST /api/feeds or GET /api/feeds:

    curl --request DELETE 'http://localhost:8080/api/feeds/REPLACE_WITH_FEED_ID' \
      --header 'Authorization: Bearer dev-secret-token'