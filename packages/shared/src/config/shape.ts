/**
 * The config key tree without zod (VM-1464): the `vibem` CLI checks `config get <path>` against it (did-you-mean
 * for an unknown key) and must stay zod-free (task 227). Generated from `ConfigSchema` by `configShape()`
 * (`controls.ts`); `shape.test.ts` fails when the schema changes — rerun it with `VIBEM_UPDATE_CONFIG_SHAPE=1`.
 */

/** Objects by key; `*` = a record (any key); `true` = a leaf. */
export interface ConfigShape {
  [key: string]: ConfigShape | true;
}

/** The node of `path` in the tree (`''` = the root), or undefined when the path is not a config key. */
export function configShapeAt(path: string, shape: ConfigShape = CONFIG_SHAPE): ConfigShape | true | undefined {
  let cur: ConfigShape | true = shape;
  if (path === '') return cur;
  for (const seg of path.split('.')) {
    if (cur === true) return undefined;
    const next: ConfigShape | true | undefined = Object.hasOwn(cur, seg) && seg !== '*' ? cur[seg] : cur['*'];
    if (next === undefined) return undefined;
    cur = next;
  }
  return cur;
}

/** The named keys directly below `path` (records have none), for did-you-mean hints. */
export function configKeysAt(path: string, shape: ConfigShape = CONFIG_SHAPE): string[] {
  const node = configShapeAt(path, shape);
  return node && node !== true ? Object.keys(node).filter((k) => k !== '*') : [];
}

// prettier-ignore
export const CONFIG_SHAPE: ConfigShape = {
  "modes": {
    "dev": {
      "provider": true,
      "model": true,
      "effort": true,
      "max_run_minutes": true,
      "min_minutes_for_new_task": true,
      "warn_before_minutes": true
    },
    "test": {
      "provider": true,
      "model": true,
      "effort": true,
      "max_run_minutes": true,
      "min_minutes_for_new_task": true,
      "warn_before_minutes": true
    },
    "merge": {
      "provider": true,
      "model": true,
      "effort": true,
      "max_run_minutes": true,
      "min_minutes_for_new_task": true,
      "warn_before_minutes": true
    },
    "research": {
      "provider": true,
      "model": true,
      "effort": true,
      "max_run_minutes": true,
      "min_minutes_for_new_task": true,
      "warn_before_minutes": true,
      "enabled": true,
      "concurrency": true,
      "max_tasks": true,
      "task_types": true,
      "write_paths": true
    },
    "design": {
      "provider": true,
      "model": true,
      "effort": true,
      "max_run_minutes": true,
      "min_minutes_for_new_task": true,
      "warn_before_minutes": true,
      "enabled": true,
      "concurrency": true,
      "max_tasks": true,
      "task_types": true,
      "write_paths": true,
      "approval": true,
      "variants": true
    }
  },
  "controller": {
    "provider": true,
    "model": true,
    "effort": true,
    "refresh_after": true,
    "refresh_after_tokens": true
  },
  "alternation": {
    "test_every_runs": true,
    "test_max_hours": true,
    "test_review_threshold": true,
    "review_gate": true
  },
  "require_test_verification": true,
  "retrospective": {
    "every_tasks": true
  },
  "review": {
    "stale_after_hours": true,
    "complete_parent_on": true
  },
  "duplicates": {
    "enabled": true,
    "threshold": true,
    "window_minutes": true
  },
  "stall": {
    "limit": true,
    "cooldown_minutes": true
  },
  "failures": {
    "auto_diagnose": true,
    "diagnoses_per_hour": true
  },
  "limits": {
    "on_limit": true,
    "fallback": {
      "dev": true,
      "test": true,
      "merge": true,
      "research": true,
      "design": true
    },
    "wait": {
      "max_hours": true,
      "then": true
    },
    "account_order": true,
    "account_strategy": true,
    "accounts": {
      "dev": true,
      "test": true,
      "merge": true,
      "controller": true,
      "chat": true,
      "research": true,
      "design": true,
      "global_controller": true
    },
    "reserved_accounts": true
  },
  "budget": {
    "daily_usd": true,
    "per_run_usd": true
  },
  "model_policy": {
    "rules": true,
    "providers": {
      "*": {
        "model": true,
        "effort": true
      }
    }
  },
  "placement": {
    "dev": {
      "require": {
        "*": true
      },
      "prefer": {
        "*": true
      }
    },
    "test": {
      "require": {
        "*": true
      },
      "prefer": {
        "*": true
      }
    },
    "merge": {
      "require": {
        "*": true
      },
      "prefer": {
        "*": true
      }
    },
    "research": {
      "require": {
        "*": true
      },
      "prefer": {
        "*": true
      }
    },
    "design": {
      "require": {
        "*": true
      },
      "prefer": {
        "*": true
      }
    },
    "memory_mode": true,
    "memory_headroom_pct": true,
    "memory_floor_mb": true,
    "memory_window_min": true,
    "memory_oom_fallback_min": true,
    "memory_swap_max_pct": true,
    "memory_psi_max": true
  },
  "resources": {
    "limits": {
      "cpus": true,
      "memory_mb": true,
      "pids": true,
      "disk_gb": true,
      "gpu": {
        "count": true,
        "vendor": true,
        "min_vram_mb": true,
        "vram_mb": true
      }
    },
    "requests": {
      "cpus": true,
      "memory_mb": true,
      "pids": true,
      "disk_gb": true
    },
    "oom_retry": true
  },
  "gpu": {
    "enforce_vram": true
  },
  "run_as": {
    "dev": true,
    "test": true,
    "merge": true,
    "research": true,
    "design": true
  },
  "runtime": {
    "dev": true,
    "test": true,
    "merge": true,
    "research": true,
    "design": true
  },
  "host_setup": true,
  "host_root_setup": true,
  "full_access": true,
  "test_machines": {
    "enabled": true
  },
  "docker_in_run": {
    "enabled": true,
    "mem_limit_mb": true
  },
  "network": {
    "dev": {
      "policy": true,
      "allow": true
    },
    "test": {
      "policy": true,
      "allow": true
    },
    "merge": {
      "policy": true,
      "allow": true
    },
    "research": {
      "policy": true,
      "allow": true
    },
    "design": {
      "policy": true,
      "allow": true
    }
  },
  "tools": {
    "policy": {
      "*": true
    },
    "check_interval_hours": true,
    "pins": {
      "*": true
    },
    "require": true,
    "preinstall": true,
    "project": true,
    "agent_policy": true,
    "conformance": true,
    "custom": {
      "*": {
        "attr": true,
        "category": true,
        "description": true,
        "smoke": true,
        "size_mb": true,
        "licence": true
      }
    },
    "skip": {
      "*": true
    },
    "exclude": {
      "*": true
    }
  },
  "packages": {
    "nixpkgs": true,
    "channel": true,
    "shared": true,
    "project": true,
    "pins": {
      "*": true
    },
    "catalog": true,
    "agent_policy": true
  },
  "mcp": {
    "dev": true,
    "test": true,
    "merge": true,
    "controller": true,
    "chat": true,
    "research": true,
    "design": true
  },
  "skills": {
    "dev": true,
    "test": true,
    "merge": true,
    "controller": true,
    "chat": true,
    "research": true,
    "design": true
  },
  "vibem_mcp": {
    "tools": {
      "dev": true,
      "test": true,
      "merge": true,
      "controller": true,
      "chat": true,
      "research": true,
      "design": true,
      "global_controller": true
    }
  },
  "preview": {
    "ports": true,
    "host": true
  },
  "gates": true,
  "gate_hooks": {
    "*": {
      "webhook": true,
      "secret": true,
      "timeout_seconds": true
    }
  },
  "context": {
    "dynamic_budget_tokens": true,
    "repo_map_tokens": true,
    "code_search_tokens": true
  },
  "prompt_builder": {
    "extra": true,
    "dev": {
      "targeted_tests": true,
      "verification": true,
      "allow_e2e": true,
      "full_gate": true,
      "ui_checks": true,
      "max_tasks": true,
      "subagents": true,
      "forbid": true,
      "extra": true
    },
    "test": {
      "max_tasks": true,
      "full_suite": true,
      "browser_checks": true,
      "may_write_tests": true,
      "focus": true,
      "forbid": true,
      "extra": true
    },
    "merge": {
      "max_tasks": true,
      "ask_owner": true,
      "forbid": true,
      "extra": true
    },
    "research": {
      "forbid": true,
      "extra": true
    },
    "design": {
      "forbid": true,
      "extra": true
    }
  },
  "registry": {
    "kind": true,
    "provider": true,
    "url": true,
    "namespace": true,
    "username": true,
    "secret": true,
    "pull_secret": true,
    "prebuild_node_images": true
  },
  "ui": {
    "send_with": true
  },
  "attachments": {
    "max_files": true,
    "image_types": true,
    "image_max_px": true,
    "image_max_mb": true,
    "file_max_mb": true,
    "total_max_mb": true,
    "file_types": true
  },
  "schedule": {
    "timezone": true,
    "work_windows": true,
    "quiet_hours": true,
    "mode_windows": {
      "dev": true,
      "test": true,
      "merge": true
    }
  },
  "inbox": {
    "auto_resolve_minutes": {
      "question": {
        "low": true,
        "normal": true,
        "urgent": true
      },
      "decision": {
        "low": true,
        "normal": true,
        "urgent": true
      },
      "proposal": {
        "low": true,
        "normal": true,
        "urgent": true
      },
      "blocked": {
        "low": true,
        "normal": true,
        "urgent": true
      },
      "assumption": true
    },
    "pause_in_quiet_hours": true,
    "stale": true,
    "stale_resolve_minutes": true
  },
  "notifications": {
    "channels": true,
    "urgent_bypass_quiet": true,
    "allow_approvals": true,
    "allow_approvals_channels": {
      "webpush": true,
      "ntfy": true,
      "telegram": true,
      "slack": true
    },
    "digest": true,
    "digest_inbox": true,
    "telegram": {
      "bot_token_secret": true,
      "chat_id": true,
      "controller_chat": true
    },
    "ntfy": {
      "server": true,
      "topic": true,
      "token_secret": true
    },
    "discord": {
      "secret": true,
      "channel_id": true
    },
    "slack": {
      "secret": true,
      "channel_id": true,
      "app_token_secret": true
    },
    "matrix": {
      "homeserver": true,
      "token_secret": true,
      "room": true
    },
    "smtp": {
      "server": true,
      "security": true,
      "username": true,
      "password_secret": true,
      "from": true,
      "to": true,
      "allow_self_signed": true
    },
    "webhook": {
      "url": true,
      "secret": true
    },
    "ui_url": true,
    "watchdog": {
      "enabled": true,
      "after_minutes": true
    },
    "routes": {
      "inbox_blocking": true,
      "inbox_approval": true,
      "inbox_question": true,
      "inbox_assumption": true,
      "run_failed": true,
      "milestone_done": true,
      "account_limit": true,
      "node_offline": true,
      "health": true,
      "digest": true
    }
  },
  "controllers": {
    "allow_approvals": true,
    "allow_approvals_until": true,
    "allow_security_changes": true,
    "allow_security_changes_until": true,
    "allow_all": true,
    "allow_all_until": true,
    "danger_mode": true,
    "danger_mode_until": true,
    "danger_mode_node": true,
    "danger_repos": true,
    "danger_companion_remote": true,
    "danger_companion_credential": true,
    "danger_companion_branch": true,
    "danger_host_rules": true,
    "danger_changelog_path": true
  },
  "git": {
    "poll_minutes": true,
    "push_max_blob_mb": true,
    "push_max_mb": true,
    "proxy_max_active": true,
    "proxy_max_queued": true,
    "proxy_queue_wait_s": true,
    "proxy_op_timeout_min": true,
    "identity": {
      "name": true,
      "email": true
    }
  },
  "integrations": {
    "health_minutes": true,
    "poll_seconds": true,
    "secret_cache_seconds": true,
    "smoke_spend_cap_usd": {
      "gemini": true,
      "openrouter": true
    },
    "roles": {
      "repo_host": true,
      "registry": true,
      "issue_sources": true,
      "notify": true,
      "ai": true,
      "deploy": true
    },
    "issue_intake": {
      "rules": true,
      "rate_limit_per_day": true,
      "comment_task_key": true,
      "close_on_done": true
    }
  },
  "mirrors": {
    "max_blob_mb": true,
    "denied_paths": true,
    "scan_allow": true
  },
  "security": {
    "secret_scan": true,
    "secret_scan_allow": true,
    "vuln_scan": true,
    "vuln_severity": true,
    "vuln_report": true
  },
  "config_sync": {
    "enabled": true,
    "milestones": true
  },
  "workshop": {
    "sleep_after_days": true,
    "archive_after_days": true
  },
  "runs": {
    "background_hold_minutes": true,
    "leftover_grace_minutes": true
  },
  "sessions": {
    "auto_sleep_minutes": {
      "controller": true,
      "chat": true
    }
  },
  "activity": {
    "retention_days": true
  },
  "trash": {
    "retention_days": true
  },
  "transcripts": {
    "keep_per_mode": true
  },
  "backups": {
    "interval_hours": true,
    "keep": true,
    "path": true,
    "transcripts": true,
    "registry": true,
    "parts": true
  },
  "whats_new": {
    "smoke_check": true
  },
  "updates": {
    "check": true,
    "channel": true,
    "interval_hours": true,
    "auto_apply": true
  },
  "db_health": {
    "growth_mb_per_day": true,
    "wal_mb": true,
    "write_p95_ms": true,
    "lock_failures": true,
    "samples": true
  },
  "doctor": {
    "interval_hours": true,
    "watch": {
      "tick_minutes": true,
      "fail_after": true,
      "recover_after": true
    }
  },
  "terminal": {
    "merge": true,
    "network": true
  },
  "permissions": {
    "dev": {
      "*": true
    },
    "test": {
      "*": true
    },
    "parallel_test": {
      "*": true
    },
    "merge": {
      "*": true
    },
    "research": {
      "*": true
    },
    "design": {
      "*": true
    },
    "chat": {
      "*": true
    },
    "workshop_chat": {
      "*": true
    },
    "project_controller": {
      "*": true
    },
    "global_controller": {
      "*": true
    }
  },
  "permissions_until": {
    "dev": {
      "*": true
    },
    "test": {
      "*": true
    },
    "parallel_test": {
      "*": true
    },
    "merge": {
      "*": true
    },
    "research": {
      "*": true
    },
    "design": {
      "*": true
    },
    "chat": {
      "*": true
    },
    "workshop_chat": {
      "*": true
    },
    "project_controller": {
      "*": true
    },
    "global_controller": {
      "*": true
    }
  },
  "parallel": {
    "max_lanes": true,
    "concurrent_test": true,
    "max_test_sessions": true
  },
  "cluster": {
    "max_parallel_runs": true,
    "slice_hours": true,
    "scheduler": true,
    "placement_wait_minutes": true
  },
  "pipelines": {
    "max_parallel": true,
    "agent": {
      "max_token_cap": true
    }
  },
  "guards": {
    "run": {
      "dev": {
        "api_calls": true,
        "tasks_created": true,
        "inbox_items": true,
        "prompt_edits": true,
        "memory_entries": true,
        "self_raise_max": true
      },
      "test": {
        "api_calls": true,
        "tasks_created": true,
        "inbox_items": true,
        "prompt_edits": true,
        "memory_entries": true,
        "self_raise_max": true
      },
      "merge": {
        "api_calls": true,
        "tasks_created": true,
        "inbox_items": true,
        "prompt_edits": true,
        "memory_entries": true,
        "self_raise_max": true
      },
      "research": {
        "api_calls": true,
        "tasks_created": true,
        "inbox_items": true,
        "prompt_edits": true,
        "memory_entries": true,
        "self_raise_max": true
      },
      "design": {
        "api_calls": true,
        "tasks_created": true,
        "inbox_items": true,
        "prompt_edits": true,
        "memory_entries": true,
        "self_raise_max": true
      }
    },
    "controller": {
      "api_calls": true,
      "tasks_created": true,
      "inbox_items": true,
      "prompt_edits": true,
      "memory_entries": true
    },
    "rate": {
      "run": {
        "per_minute": true,
        "burst": true
      },
      "controller": {
        "per_minute": true,
        "burst": true
      },
      "owner": {
        "per_minute": true,
        "burst": true
      }
    },
    "stop_after_refusals": true
  },
  "history": {
    "retention_days": {
      "task": true,
      "project": true,
      "milestone": true,
      "config": true
    }
  }
};
