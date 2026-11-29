package router

import "github.com/gin-gonic/gin"

// registerAdmin wires the internal admin API (/internal/admin/*) used by the
// app-admin console. It is registered on a fresh group so the X-Admin-Token
// middleware never applies to /v1 or the legacy /internal routes.
func registerAdmin(e *gin.Engine, d Deps) {
	g := e.Group("/internal/admin", adminTokenAuth(d.Cfg))
	g.GET("/overview", func(c *gin.Context) { adminOverview(c, d) })
	g.GET("/executions", func(c *gin.Context) { adminExecutions(c, d) })
	g.GET("/executions/:id", func(c *gin.Context) { adminExecutionDetail(c, d) })
	g.POST("/executions/:id/cancel", func(c *gin.Context) { adminCancelExecution(c, d) })
	g.GET("/leases", func(c *gin.Context) { adminLeases(c, d) })
	g.DELETE("/leases/:id", func(c *gin.Context) { adminReleaseLease(c, d) })
	// Admin ops terminal: connectable live leases + one shell command per call.
	g.GET("/console/targets", func(c *gin.Context) { adminConsoleTargets(c, d) })
	g.POST("/console/exec", func(c *gin.Context) { adminConsoleExec(c, d) })
	g.GET("/quota", func(c *gin.Context) { adminQuota(c, d) })
	g.GET("/audit", func(c *gin.Context) { adminAudit(c, d) })
	g.GET("/config", func(c *gin.Context) { adminConfig(c, d) })
	g.GET("/packages", func(c *gin.Context) { adminPackages(c, d) })
	g.GET("/packages/search", func(c *gin.Context) { adminPackageSearch(c, d) })
	g.GET("/packages/versions", func(c *gin.Context) { adminPackageVersions(c, d) })
	g.GET("/packages/events", func(c *gin.Context) { adminPackageEvents(c, d) })
	g.GET("/packages/jobs", func(c *gin.Context) { adminPackageJobs(c, d) })
	g.GET("/packages/jobs/:id", func(c *gin.Context) { adminPackageJob(c, d) })
	g.POST("/packages/resolve", func(c *gin.Context) { adminPackageResolve(c, d) })
	g.POST("/packages/install", func(c *gin.Context) { adminPackageInstall(c, d) })
	g.POST("/packages/rollback", func(c *gin.Context) { adminPackageRollback(c, d) })
	g.GET("/storage/overview", func(c *gin.Context) { adminStorageOverview(c, d) })
	g.GET("/storage/workspaces", func(c *gin.Context) { adminStorageWorkspaces(c, d) })
	g.POST("/storage/workspaces/:uid/purge", func(c *gin.Context) { adminStorageWorkspacePurge(c, d) })
	g.GET("/storage/artifacts", func(c *gin.Context) { adminStorageArtifacts(c, d) })
	g.POST("/storage/artifacts/purge", func(c *gin.Context) { adminStorageArtifactsPurge(c, d) })
}
