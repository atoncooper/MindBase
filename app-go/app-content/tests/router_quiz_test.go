package tests

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"app-content/internal/config"
	"app-content/internal/middleware"
	quizrouter "app-content/internal/router/quiz"
	quizsvc "app-content/internal/service/quiz"

	"github.com/gin-gonic/gin"
)

func newQuizEngine(t *testing.T) http.Handler {
	t.Helper()
	opts := middleware.Options{CORS: config.CORSConfig{AllowOrigins: []string{"http://localhost:3000"}}}
	e := gin.New()
	opts.Apply(e)
	quizrouter.Register(e, quizrouter.Deps{Quiz: quizsvc.New(nil, nil), InternalAPIKey: "test-internal-key"})
	installFallbacks(e)
	return e
}

func TestQuizRouterProtectedEndpointsRequireXUid(t *testing.T) {
	e := newQuizEngine(t)
	for _, target := range []string{"/quiz/history", "/quiz/wrong-answers", "/quiz/export", "/internal/quiz/wrong-answers"} {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("%s status = %d, want 401", target, w.Code)
		}
	}
}

func TestQuizRouterUnknownRouteIsJSON(t *testing.T) {
	e := newQuizEngine(t)
	w := httptest.NewRecorder()
	e.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/no-such-route", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), "detail") {
		t.Fatalf("body %q is not the JSON detail envelope", w.Body.String())
	}
}
