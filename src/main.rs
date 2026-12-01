//! multipool — multi-provider API key pool gateway (Rust).
//!
//!   multipool            run the gateway (dashboard /admin, API /v1 and /p/{slug}/v1)
//!   multipool tui ...    live provider stats + request log in the terminal

mod adapters;
mod admin;
mod auth;
mod db;
mod logbus;
mod oauth;
mod pool;
mod proxy;
mod tui;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::Request;
use axum::routing::get;
use axum::Router;
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct AppState {
    pub db: Arc<db::Db>,
    pub pools: pool::PoolManager,
    pub oauth: oauth::OAuth,
    pub http: reqwest::Client,
    pub logbus: logbus::LogBus,
    pub limiter: auth::LoginLimiter,
    pub version: String,
    pub trust_proxy: bool,
    pub shutdown: tokio::sync::watch::Receiver<bool>,
    model_locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
}

impl AppState {
    /// One model-list refresh per pool at a time.
    pub fn model_lock(&self, pool_id: i64) -> Arc<tokio::sync::Mutex<()>> {
        self.model_locks.lock().unwrap().entry(pool_id).or_default().clone()
    }
}

fn env_or(k: &str, d: &str) -> String {
    std::env::var(k).ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| d.to_string())
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("tui") {
        return tui::run(&args[1..]);
    }
    if matches!(args.first().map(String::as_str), Some("--version") | Some("-V")) {
        println!("multipool {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args.first().map(String::as_str) == Some("healthcheck") {
        std::process::exit(if healthcheck() { 0 } else { 1 });
    }
    if matches!(args.first().map(String::as_str), Some("--help") | Some("-h") | Some("help")) {
        println!(
            "multipool {} — gateway multi-provider API key pool\n\n  multipool              jalankan gateway (dashboard /admin, API /v1 & /p/{{slug}}/v1)\n  multipool tui [opsi]   pantau provider & log live di terminal (multipool tui --help)\n  multipool healthcheck  cek /healthz di PORT lokal (exit 0 = sehat)\n  multipool --version",
            env!("CARGO_PKG_VERSION")
        );
        return Ok(());
    }
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(serve())
}

async fn serve() -> anyhow::Result<()> {
    let level = env_or("LOG_LEVEL", "info");
    let level = match level.as_str() {
        "trace" | "debug" | "info" | "warn" | "error" => level,
        "fatal" | "silent" => "error".into(),
        _ => "info".into(),
    };
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::new(format!("multipool={level},tower_http=warn"))).init();

    let port: u16 = env_or("PORT", "3600").parse().unwrap_or(3600);
    let retention_days: i64 = env_or("LOG_RETENTION_DAYS", "30").parse::<i64>().unwrap_or(30).max(1);
    let db = Arc::new(db::Db::open(&db::default_db_path())?);

    // seed admin credentials on first start
    if db.get_setting("admin_user").is_none() {
        db.set_setting("admin_user", &env_or("ADMIN_USER", "admin"));
    }
    if db.get_setting("admin_pass_hash").is_none() {
        db.set_setting("admin_pass_hash", &auth::hash_password(&env_or("ADMIN_PASSWORD", "admin")));
    }

    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Duration::from_secs(30))
        .build()?;
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let app = Arc::new(AppState {
        pools: pool::PoolManager::new(db.clone()),
        oauth: oauth::OAuth::new(db.clone(), http.clone()),
        db: db.clone(),
        http,
        logbus: logbus::LogBus::default(),
        limiter: auth::LoginLimiter::default(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        trust_proxy: std::env::var("TRUST_PROXY").map(|v| v == "1").unwrap_or(false),
        shutdown: shutdown_rx,
        model_locks: Mutex::new(HashMap::new()),
    });

    let started = std::time::Instant::now();
    let router: Router = Router::new()
        .route("/healthz", get(move || async move { axum::Json(json!({ "ok": true, "uptime": started.elapsed().as_secs_f64() })) }))
        .merge(admin::router(app.clone()))
        .fallback(fallback)
        .layer(DefaultBodyLimit::max(proxy::BODY_LIMIT))
        .with_state(app.clone());

    // retention: request_log every 10 min; affinity sessions idle 24h every hour
    {
        let app = app.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(600));
            loop {
                t.tick().await;
                let cutoff = db::now_ms() - retention_days * 24 * 60 * 60 * 1000;
                let _ = app.db.with(|c| c.execute("DELETE FROM request_log WHERE ts < ?", [cutoff]));
            }
        });
    }
    {
        let app = app.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(3600));
            loop {
                t.tick().await;
                app.pools.prune_sessions();
            }
        });
    }

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    tracing::info!("multipool listening on :{port} (dashboard: /admin, api: /v1 & /p/{{slug}}/v1)");
    axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            let _ = shutdown_tx.send(true); // ends live log streams
            tokio::spawn(async {
                tokio::time::sleep(Duration::from_secs(8)).await;
                std::process::exit(0); // in-flight requests had their chance
            });
        })
        .await?;
    db.close();
    Ok(())
}

/// Tiny dependency-free probe for container healthchecks: GET /healthz on the local PORT.
fn healthcheck() -> bool {
    use std::io::{Read, Write};
    let port = env_or("PORT", "3600");
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&format!("127.0.0.1:{port}").parse().unwrap(), Duration::from_secs(3)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(3)));
    if s.write_all(b"GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n").is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).unwrap_or(0);
    String::from_utf8_lossy(&buf[..n]).split_whitespace().nth(1) == Some("200")
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}

/// `/v1/*` and `/p/{slug}/v1/*` go to the proxy; anything else is a JSON 404.
async fn fallback(State(app): State<Arc<AppState>>, req: Request<Body>) -> axum::response::Response {
    let path = req.uri().path().to_string();
    if path.starts_with("/v1/") || path.starts_with("/p/") {
        return proxy::handle(app, req).await;
    }
    proxy::json_response(
        404,
        &json!({ "message": format!("Route {}:{} not found", req.method(), path), "error": "Not Found", "statusCode": 404 }),
    )
}
