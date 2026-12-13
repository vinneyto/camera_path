import argparse
from copy import deepcopy

import uvicorn


def run() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--reload", action="store_true")
    options = parser.parse_args()

    log_config = deepcopy(uvicorn.config.LOGGING_CONFIG)
    log_config["formatters"]["default"]["()"] = "camera_path.request_logging.SafeASGIFormatter"
    log_config["loggers"]["camera_path"] = {
        "handlers": ["default"],
        "level": "INFO",
        "propagate": False,
    }
    uvicorn.run(
        "camera_path.api:app",
        host="127.0.0.1",
        port=options.port,
        reload=options.reload,
        proxy_headers=False,
        log_config=log_config,
    )


if __name__ == "__main__":
    run()
