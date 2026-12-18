#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2026 ImmortalWrt.org

# 下载分流规则用到的 geosite 域名规则集

. /lib/functions.sh

NAME="homeproxy"
RULESET_DIR="/etc/$NAME/ruleset/shunt"
RULESET_URL="https://fastly.jsdelivr.net/gh/1715173329/sing-geosite@${RULESET_REF:-rule-set-unstable}"

RUN_DIR="/var/run/$NAME"
LOG_PATH="$RUN_DIR/$NAME.log"
# rpcd 的 umask 为 077，而 sing-box 以普通用户运行，需保证规则集可读
umask 022
mkdir -p "$RULESET_DIR" "$RUN_DIR"
chmod 0755 "${RULESET_DIR%/*}" "$RULESET_DIR"

log() {
	echo -e "$(date "+%Y-%m-%d %H:%M:%S") [GEOSITE] $*" >> "$LOG_PATH"
}

# 名称会拼进路径和 URL，只接受列表名中会出现的字符
valid_name() {
	case "$1" in
	""|[!a-z0-9]*|*[!a-z0-9!@._-]*) return 1 ;;
	*) return 0 ;;
	esac
}

download() {
	local name="$1"
	local file="$RULESET_DIR/$name.srs"
	local tmp="$RUN_DIR/geosite-$name.$$"
	local ret=0

	# 反编译一次以确认文件完整，避免损坏的规则集导致 sing-box 无法启动
	if wget --timeout=10 -q "$RULESET_URL/geosite-$name.srs" -O "$tmp.srs" && \
	   /usr/bin/sing-box rule-set decompile "$tmp.srs" -o "$tmp.json" >"/dev/null" 2>&1; then
		# 内容没有变化时不写闪存
		if ! cmp -s "$tmp.srs" "$file"; then
			chmod 0644 "$tmp.srs"
			mv -f "$tmp.srs" "$file" || ret=1
		fi
	else
		ret=1
	fi

	rm -f "$tmp.srs" "$tmp.json"
	[ "$ret" -eq "0" ] || log "Failed to download domain list: $name."
	return "$ret"
}

append_name() {
	valid_name "$1" || return 0
	case " $names " in
	*" $1 "*) ;;
	*) names="$names $1" ;;
	esac
}

collect_names() {
	local cfg="$1" enabled_only="$2" enabled
	config_get_bool enabled "$cfg" "enabled" "0"
	[ "$enabled_only" != "1" ] || [ "$enabled" = "1" ] || return 0
	config_list_foreach "$cfg" "geosite" append_name
}

download_all() {
	local name pid pids ret=0

	for name in $names; do
		# 上游已移除的列表保留本地旧文件，不算作更新失败
		if [ -n "$2" ] && ! grep -qxF -e "$name" "$2"; then
			log "Domain list $name is no longer provided, keep the local copy."
			continue
		fi
		[ "$1" != "missing" ] || [ ! -s "$RULESET_DIR/$name.srs" ] || continue
		download "$name" &
		pids="$pids $!"
	done
	for pid in $pids; do
		wait "$pid" || ret=1
	done

	return "$ret"
}

names=""
case "$1" in
"fetch")
	valid_name "$2" || exit 1
	download "$2"
	;;
"sync")
	# 服务启动前补齐缺失的规则集
	config_load "$NAME"
	config_foreach collect_names "shunt_rule" "1"
	download_all "missing"
	;;
"update")
	# 更新所有用到的规则集，并清理不再使用的
	config_load "$NAME"
	config_foreach collect_names "shunt_rule" "0"
	for file in "$RULESET_DIR"/*.srs; do
		[ -e "$file" ] || continue
		name="${file##*/}"
		case " $names " in
		*" ${name%.srs} "*) ;;
		*) rm -f "$file" ;;
		esac
	done
	download_all "all" "$2"
	;;
*)
	echo -e "Usage: $0 <fetch NAME / sync / update [CATALOG]>"
	exit 1
	;;
esac
