local ok_css, css_src = pcall(tern.fs.read, tern.plugin.dir .. "/sam.css")
if ok_css and type(css_src) == "string" and css_src ~= "" then
	pcall(tern.css, "sam", css_src)
end

local SAM_HOST = tern.getenv("SAM_HOST_BIN") or (tern.plugin.dir .. "/bin/sam-host")
if not tern.fs.exists(SAM_HOST) then
	SAM_HOST = "sam-host"
end

local function sanitize_key(raw)
	local s = tostring(raw or ""):gsub("^%s+", ""):gsub("%s+$", "")
	if s == "" then return "main" end
	if s:match("^[A-Za-z0-9._-]+$") and not s:match("^%.") and not s:find("%.%.") then
		return s:sub(1, 48)
	end
	return "w-" .. tostring(#s)
end

local win_key = "main"
local host_proc = nil
local start_host = nil
local is_leader = false
local is_busy = false
local restarting = false
local backoff_ms = 500
local req_seq = 0
local sam_pane_id = nil

local conv_globals = {}
local conv_last = nil
local conv_out = ""
local canvas_handler = nil

local lua_queue = {}
local lua_running = false

local pending_sched = {}
local pending_runs = {}
local cached_tasks = {}

local function send_host(obj)
	if host_proc then
		pcall(function()
			host_proc:write(tern.json.encode(obj) .. "\n")
		end)
	end
end

local function serialize_val(v, depth)
	depth = depth or 0
	if depth > 4 then return "..." end
	local t = type(v)
	if t == "nil" then return "nil" end
	if t == "boolean" or t == "number" then return tostring(v) end
	if t == "string" then return v end
	if t == "table" then
		local ok, enc = pcall(tern.json.encode, v)
		if ok then return enc end
		local parts = {}
		for k, val in pairs(v) do
			table.insert(parts, tostring(k) .. "=" .. serialize_val(val, depth + 1))
		end
		return "{" .. table.concat(parts, ", ") .. "}"
	end
	return tostring(v)
end

local function safe_json(v)
	local ok, enc = pcall(tern.json.encode, v)
	if ok then return enc end
	return serialize_val(v)
end

local function build_outline(cx)
	local lines = {}
	local ok_s, cur = pcall(function() return cx.sessions:current() end)
	local focused = nil
	pcall(function() focused = cx.session:focused() end)
	if ok_s and cur then
		table.insert(lines, "Session: " .. tostring(cur.name or cur.id or "default"))
	end
	local tabs = {}
	pcall(function() tabs = cx.session:tabs() or {} end)
	local panes = {}
	pcall(function() panes = cx.session:panes() or {} end)
	local by_tab = {}
	local parked = {}
	for _, p in ipairs(panes) do
		if p.parked then
			table.insert(parked, p)
		else
			local tid = p.tab or 0
			by_tab[tid] = by_tab[tid] or {}
			table.insert(by_tab[tid], p)
		end
	end
	for idx, tab in ipairs(tabs) do
		local tid = tab.tab or tab.id or idx
		table.insert(lines, string.format("Tab %d [%s] %s", idx, tostring(tid), tostring(tab.title or tab.name or "")))
		for _, p in ipairs(by_tab[tid] or {}) do
			local mark = (focused and p.pane == focused) and "*" or " "
			local fl = p.floating and " [float]" or ""
			local cwd = p.cwd and (" cwd=" .. tostring(p.cwd)) or ""
			local run = (p.running and p.running.line) and (" running=" .. tostring(p.running.line)) or ""
			local last = (p.last and p.last.status ~= nil) and (" exit=" .. tostring(p.last.status)) or ""
			table.insert(lines, string.format(" %s[%s] %s %s%s%s%s%s", mark, tostring(p.pane), tostring(p.kind or "pane"), tostring(p.title or p.program or ""), fl, cwd, run, last))
		end
	end
	if #parked > 0 then
		table.insert(lines, "Parked:")
		for _, p in ipairs(parked) do
			table.insert(lines, string.format("  [%s] %s %s", tostring(p.pane), tostring(p.kind or "pane"), tostring(p.title or p.program or "")))
		end
	end
	return table.concat(lines, "\n")
end

local HELP_TOPICS = {
	index = table.concat({
		"Topics: cx.session, cx.layout, cx.canvas, cx.whiteboard, cx.settings, cx.actions, cx.procs, cx.sessions, cx.hosts, cx.board, cx.docs, cx.agents, cx.git, cx.screen, cx.notebook, cx.db, cx.browser, tern.sam",
		"Helpers: await(x), await_all(list), see(path), print(...), _, _out, help(topic)",
	}, "\n"),
	["cx.session"] = "cx.session: panes(), tabs(), focused(), resolve(spec), pane(id), tab_of(pane), read(pane, opts?), selection(pane?, opts?), surface(pane, opts?), settle(pane, ms?)",
	["cx.layout"] = "cx.layout: new_tab(opts?), split(pane, dir?, opts?), focus(pane), move(pane, target, dir), resize(pane, delta), close(pane), float(pane, over?, corner?, opts?), dock(pane, target?, dir?, reveal?), park(pane), unpark(pane, reveal?), arrange(spec), snapshot(), restore(snap), name_tab(tab, name?), color_tab(tab, color?), order_tab(tab, pos)",
	["cx.canvas"] = "cx.canvas: open({title, about, view}), set(pane, change), get(pane), list(), reveal(pane, target)",
	["cx.whiteboard"] = "cx.whiteboard: open(opts?), read(pane?, query?), edit(pane?, edits)",
	["cx.settings"] = "cx.settings: get(key), set(key, val), set_many(patch), list(prefix?), describe(key), themes(), keybinds(), bind(chord, act), unbind(chord), reset(chord)",
	["cx.actions"] = "cx.actions: list(query?), describe(id), run(id_or_label), keys()",
	["cx.procs"] = "cx.procs: list(opts?), find(name_or_pid), children(pid), signal(pid, sig), profile(pid, opts?), open()",
	["cx.sessions"] = "cx.sessions: list(), current(), create({name, cwd}), switch(id_or_name), close(id_or_name), lock(), unlock()",
	["cx.agents"] = "cx.agents: list(), get(pane), start({prompt, cwd, command, how}), ask(pane, text), wait(pane, opts?)",
	["tern.sam"] = "tern.sam: schedule({title, when?, on?, pane?, check?, prompt?}), tasks(), cancel(id), on_canvas(fn)",
}

local function sched_rpc(op, payload, cb)
	req_seq = req_seq + 1
	local id = "sc" .. tostring(req_seq)
	pending_sched[id] = cb
	send_host({ v = 1, type = "schedule_op", id = id, op = op, payload = payload })
end

local function make_await(cur_cx_ref, is_settled)
	local function await_one(x)
		if is_settled() then error("execution timed out") end
		if (type(x) ~= "userdata" and type(x) ~= "table") then return x end
		local ok_n, nxt = pcall(function() return x.next end)
		if not ok_n or type(nxt) ~= "function" then return x end
		local co = coroutine.running()
		x:next(function(val, err, ncx)
			if is_settled() then return end
			if ncx then cur_cx_ref.cx = ncx end
			coroutine.resume(co, val, err)
		end)
		local val, err = coroutine.yield()
		if is_settled() then error("execution timed out") end
		if err ~= nil then error(tostring(err)) end
		return val
	end

	local function await_all(list)
		if type(list) ~= "table" then return {} end
		local n = #list
		if n == 0 then return {} end
		local results = {}
		local remaining = 0
		local first_err = nil
		local co = coroutine.running()
		for i = 1, n do
			local item = list[i]
			local ok_n, nxt = false, nil
			if type(item) == "userdata" or type(item) == "table" then
				ok_n, nxt = pcall(function() return item.next end)
			end
			if ok_n and type(nxt) == "function" then
				remaining = remaining + 1
				item:next(function(val, err, ncx)
					if is_settled() then return end
					if ncx then cur_cx_ref.cx = ncx end
					if err ~= nil and first_err == nil then
						first_err = tostring(err)
					else
						results[i] = val
					end
					remaining = remaining - 1
					if remaining == 0 then
						coroutine.resume(co)
					end
				end)
			else
				results[i] = item
			end
		end
		if remaining > 0 then
			coroutine.yield()
		end
		if is_settled() then error("execution timed out") end
		if first_err ~= nil then error(first_err) end
		return results
	end

	return await_one, await_all
end

local function run_serialized_tool(job)
	table.insert(lua_queue, job)
	if lua_running then return end

	local function pump()
		if #lua_queue == 0 then
			lua_running = false
			return
		end
		lua_running = true
		local cur = table.remove(lua_queue, 1)
		local settled = false
		local images = {}
		local prints = {}
		local cur_cx_ref = { cx = cur.cx }
		local timer_handle = nil

		local function finish(text, is_err)
			if settled then return end
			settled = true
			if timer_handle then
				pcall(function() timer_handle:cancel() end)
			end
			send_host({
				v = 1,
				type = "tool_result",
				id = cur.id,
				text = tostring(text or ""),
				isError = is_err == true,
				images = #images > 0 and images or nil,
			})
			pump()
		end

		local timeout_ms = 30000
		if cur.name == "lua" and type(cur.args.timeout_ms) == "number" then
			timeout_ms = math.max(100, math.min(120000, math.floor(cur.args.timeout_ms)))
		elseif cur.name == "send_input" and type(cur.args.wait_ms) == "number" then
			timeout_ms = math.max(5000, math.min(65000, math.floor(cur.args.wait_ms) + 5000))
		elseif cur.name == "processes" and type(cur.args.seconds) == "number" then
			timeout_ms = math.max(10000, math.min(125000, math.floor(cur.args.seconds) * 1000 + 5000))
		end
		timer_handle = tern.timer(timeout_ms, function()
			finish("tool " .. cur.name .. " timed out after " .. tostring(timeout_ms) .. "ms", true)
		end)

		local await_one, await_all = make_await(cur_cx_ref, function() return settled end)

		local co = coroutine.create(function()
			local ok, res = pcall(function()
				local cx = cur_cx_ref.cx
				local args = cur.args or {}
				if cur.name == "lua" then
					local sam_api = {
						schedule = function(spec)
							local wait_co = coroutine.running()
							local done_res, done_err
							sched_rpc("add", spec, function(ok_r, data, err)
								if settled then return end
								done_res, done_err = data, err
								coroutine.resume(wait_co)
							end)
							coroutine.yield()
							if done_err then error(done_err) end
							sched_rpc("list", nil, function(ok_l, list)
								if ok_l and type(list) == "table" then cached_tasks = list end
							end)
							return done_res
						end,
						tasks = function()
							local wait_co = coroutine.running()
							local done_res, done_err
							sched_rpc("list", nil, function(ok_r, data, err)
								if settled then return end
								done_res, done_err = data, err
								if ok_r and type(data) == "table" then cached_tasks = data end
								coroutine.resume(wait_co)
							end)
							coroutine.yield()
							if done_err then error(done_err) end
							return done_res
						end,
						cancel = function(id)
							local wait_co = coroutine.running()
							local done_res, done_err
							sched_rpc("cancel", { id = id }, function(ok_r, data, err)
								if settled then return end
								done_res, done_err = data, err
								coroutine.resume(wait_co)
							end)
							coroutine.yield()
							if done_err then error(done_err) end
							sched_rpc("list", nil, function(ok_l, list)
								if ok_l and type(list) == "table" then cached_tasks = list end
							end)
							return done_res
						end,
						on_canvas = function(fn)
							canvas_handler = type(fn) == "function" and fn or nil
						end,
					}
					local tern_proxy = setmetatable({ sam = sam_api }, { __index = tern })
					local env = setmetatable({}, {
						__index = function(_t, k)
							if k == "cx" then return cur_cx_ref.cx end
							if k == "tern" then return tern_proxy end
							if k == "await" then return await_one end
							if k == "await_all" then return await_all end
							if k == "print" then
								return function(...)
									local n = select("#", ...)
									local row = {}
									for i = 1, n do
										table.insert(row, serialize_val(select(i, ...)))
									end
									table.insert(prints, table.concat(row, "\t"))
								end
							end
							if k == "see" then
								return function(p)
									if type(p) ~= "string" or p == "" then error("see() expects a file path") end
									if #images >= 8 then error("see() limit is 8 images per call") end
									table.insert(images, p)
								end
							end
							if k == "help" then
								return function(topic)
									if not topic or topic == "" then return HELP_TOPICS.index end
									return HELP_TOPICS[tostring(topic)] or ("Unknown topic: " .. tostring(topic) .. "\n" .. HELP_TOPICS.index)
								end
							end
							if k == "_" then return conv_last end
							if k == "_out" then return conv_out end
							if conv_globals[k] ~= nil then return conv_globals[k] end
							return _G[k]
						end,
						__newindex = function(_t, k, v)
							conv_globals[k] = v
						end,
					})
					local fn, compile_err = loadstring(tostring(args.code or ""), "=sam_lua")
					if not fn then error(tostring(compile_err)) end
					setfenv(fn, env)
					local ret = { fn() }
					conv_last = ret[1]
					conv_out = table.concat(prints, "\n")
					local out_parts = {}
					if conv_out ~= "" then table.insert(out_parts, conv_out) end
					if #ret > 0 then
						local rstrs = {}
						for i = 1, #ret do table.insert(rstrs, serialize_val(ret[i])) end
						table.insert(out_parts, table.concat(rstrs, "\t"))
					end
					return #out_parts > 0 and table.concat(out_parts, "\n") or "ok"
				elseif cur.name == "inspect" then
					local obj = tostring(args.object or "window")
					if obj == "window" then
						return build_outline(cx)
					elseif obj == "session" then
						return safe_json(cx.sessions:list())
					elseif obj == "host" then
						return safe_json(cx.hosts:list())
					elseif obj == "tab" then
						return safe_json(cx.session:tabs())
					elseif obj == "pane" then
						if args.target ~= nil then return safe_json(cx.session:pane(args.target)) end
						return safe_json(cx.session:panes())
					elseif obj == "block" then
						local p = args.target ~= nil and args.target or cx.session:focused()
						return safe_json(cx.session:read(p))
					elseif obj == "agent" then
						return safe_json(cx.agents:list())
					elseif obj == "settings" then
						return safe_json(cx.settings:list(args.target and tostring(args.target) or nil))
					elseif obj == "process" then
						return safe_json(await_one(cx.procs:list({ limit = args.limit or 50 })))
					end
					error("unknown inspect object: " .. obj)
				elseif cur.name == "read_block" then
					local opts = {}
					if type(args.lines) == "number" then opts.lines = args.lines end
					if type(args.scrollback) == "boolean" then opts.scrollback = args.scrollback end
					return safe_json(cx.session:read(args.pane, opts))
				elseif cur.name == "send_input" then
					local p = args.pane
					if type(p) == "string" then p = cx.session:resolve(p) end
					if type(p) ~= "number" then error("pane not found: " .. tostring(args.pane)) end
					local text = tostring(args.text or "")
					if args.submit then text = text .. "\r" end
					cx:run(p, text)
					if type(args.wait_ms) == "number" and args.wait_ms > 0 then
						await_one(cx.session:settle(p, args.wait_ms))
						return safe_json(cur_cx_ref.cx.session:read(p, { lines = 120 }))
					end
					return "sent"
				elseif cur.name == "run_command" then
					local cmd = tostring(args.command or "")
					local ok_c = pcall(function() cx:command(cmd) end)
					if not ok_c then cx:action(cmd) end
					return "ran " .. cmd
				elseif cur.name == "session" then
					local act = tostring(args.action or "list")
					if act == "list" then return safe_json(cx.sessions:list())
					elseif act == "switch" then cx.sessions:switch(args.target or args.name); return "switched"
					elseif act == "create" then return safe_json(cx.sessions:create({ name = args.name, cwd = args.cwd }))
					elseif act == "rename" then
						local sid = type(args.target) == "number" and args.target or (cx.sessions:current().id)
						local ok_r, reason = cx.layout:rename_session(sid, tostring(args.name or ""))
						if not ok_r then error(tostring(reason or "rename failed")) end
						return "renamed"
					elseif act == "close" then cx.sessions:close(args.target or args.name); return "closed"
					elseif act == "lock" then cx.sessions:lock(); return "locked"
					elseif act == "unlock" then cx.sessions:unlock(); return "unlocked"
					end
					error("unknown session action: " .. act)
				elseif cur.name == "configure" then
					if args.themes then return safe_json(cx.settings:themes()) end
					if args.get then return safe_json(cx.settings:get(tostring(args.get))) end
					if args.bind then cx.settings:bind(args.bind.chord, args.bind.action); return "bound" end
					if args.unbind then cx.settings:unbind(tostring(args.unbind)); return "unbound" end
					if args.reset then cx.settings:reset(tostring(args.reset)); return "reset" end
					if type(args.settings) == "table" then return safe_json(cx.settings:set_many(args.settings)) end
					return safe_json(cx.settings:list())
				elseif cur.name == "actions" then
					if args.keys then return safe_json(cx.actions:keys()) end
					if args.describe then return safe_json(cx.actions:describe(tostring(args.describe))) end
					if args.run then return tostring(cx.actions:run(tostring(args.run))) end
					return safe_json(cx.actions:list(args.query and tostring(args.query) or nil))
				elseif cur.name == "processes" then
					local act = tostring(args.action or "list")
					if act == "list" then return safe_json(await_one(cx.procs:list({ limit = args.limit or 100 })))
					elseif act == "find" then return safe_json(await_one(cx.procs:find(args.pid or args.query)))
					elseif act == "signal" then return safe_json(cx.procs:signal(args.pid, args.signal))
					elseif act == "profile" then return safe_json(await_one(cx.procs:profile(args.pid, { seconds = args.seconds or 10 })))
					elseif act == "open" then return tostring(cx.procs:open())
					end
					error("unknown processes action: " .. act)
				elseif cur.name == "arrange" then
					return safe_json(cx.layout:arrange(args))
				elseif cur.name == "canvas_read" then
					local query = {}
					if args.ids then query.ids = args.ids end
					if args.area then query.area = args.area end
					return safe_json(cx.whiteboard:read(args.pane, query))
				elseif cur.name == "canvas_edit" then
					return safe_json(cx.whiteboard:edit(args.pane, args.edits))
				end
				error("unknown window tool: " .. tostring(cur.name))
			end)
			if ok then
				finish(res, false)
			else
				finish(tostring(res), true)
			end
		end)
		local rok, rerr = coroutine.resume(co)
		if not rok then finish(tostring(rerr), true) end
	end

	pump()
end

local function find_sam_pane(cx)
	local panes = {}
	pcall(function() panes = cx.session:panes() or {} end)
	if sam_pane_id then
		for _, p in ipairs(panes) do
			if p.pane == sam_pane_id then return p end
		end
		sam_pane_id = nil
	end
	for _, p in ipairs(panes) do
		if p.block == "sam.chat" or p.title == "Sam" then
			sam_pane_id = p.pane
			return p
		end
	end
	return nil
end

local function ensure_host(cx)
	if not cx then return end
	local ok_k, wk = pcall(function() return cx:window_key() end)
	if ok_k and wk and wk ~= "" then
		win_key = sanitize_key(wk)
	end
	if not host_proc and start_host then
		start_host(cx)
	end
end

local function toggle_sam(cx)
	ensure_host(cx)
	local existing = find_sam_pane(cx)
	local focused = nil
	pcall(function() focused = cx.session:focused() end)
	if existing then
		if focused and existing.pane == focused and not existing.parked then
			cx.layout:park(existing.pane)
			return
		end
		if existing.parked then
			cx.layout:unpark(existing.pane, { focus = true })
			pcall(function() cx.layout:float(existing.pane, focused, "tr", { focus = true, size = { 0.36, 0.78 } }) end)
			return
		end
		cx.layout:focus(existing.pane)
		return
	end
	local pane = cx:new_block("sam.chat", { win_key })
	if type(pane) == "number" then
		sam_pane_id = pane
		pcall(function() cx.layout:float(pane, focused, "tr", { focus = true, size = { 0.36, 0.78 } }) end)
		pcall(function() cx.layout:focus(pane) end)
	else
		cx:toast("Sam block is not ready yet")
	end
end

local function eval_task_check(task, ev, cx)
	if not task.check or task.check == "" then
		return task.prompt or ""
	end
	local fn, err = loadstring(task.check, "=sam_check")
	if not fn then return nil end
	local env = setmetatable({ cx = cx, tern = tern }, { __index = _G })
	setfenv(fn, env)
	local ok, factory = pcall(fn)
	if not ok then return nil end
	if type(factory) == "function" then
		local ok2, res = pcall(factory, ev, cx, task.state or {})
		if not ok2 then return nil end
		return res
	end
	return factory
end

local function fire_task(task, ev, cx)
	local res = eval_task_check(task, ev, cx)
	if res == nil then return end
	if res == false then
		sched_rpc("record_run", { task_id = task.id, title = task.title, status = "suppressed", end_task = true })
		return
	end
	if type(res) == "string" and (not task.prompt or task.prompt == "") then
		cx:toast("Sam [" .. task.title .. "]: " .. res)
		sched_rpc("record_run", { task_id = task.id, title = task.title, status = "ok", summary = res, when = task.when, state = task.state })
		return
	end
	req_seq = req_seq + 1
	local run_id = "tk" .. tostring(req_seq)
	local extra = type(res) == "string" and res or safe_json(res)
	local prompt_text = string.format('[task #%s "%s"] %s\n%s', tostring(task.id), tostring(task.title), tostring(task.prompt or ""), extra)
	pending_runs[run_id] = task
	send_host({
		v = 1,
		type = "prompt",
		run_id = run_id,
		text = prompt_text,
		source = task.builtin and "heartbeat" or "task",
		task_id = task.id,
	})
end

start_host = function(cx)
	if host_proc then return end
	local ok_k, wk = pcall(function() return cx:window_key() end)
	win_key = sanitize_key(ok_k and wk or "")
	local ok, child = pcall(function()
		return tern.process.spawn({ SAM_HOST, "--window", win_key }, {
			split = "lines",
			stdout = function(line, fresh_cx)
				local pok, msg = pcall(tern.json.decode, line)
				if not pok or type(msg) ~= "table" or msg.v ~= 1 then return end
				if msg.type == "ready" then
					backoff_ms = 500
					is_leader = msg.isLeader == true
					sched_rpc("list", nil, function(ok_l, list)
						if ok_l and type(list) == "table" then cached_tasks = list end
					end)
				elseif msg.type == "request_outline" and fresh_cx then
					send_host({ v = 1, type = "outline", id = tostring(msg.id or ""), text = build_outline(fresh_cx) })
				elseif msg.type == "tool_call" and fresh_cx then
					run_serialized_tool({ id = tostring(msg.id or ""), name = tostring(msg.name or ""), args = msg.arguments or {}, cx = fresh_cx })
				elseif msg.type == "reset_env" then
					conv_globals = {}
					conv_last = nil
					conv_out = ""
					canvas_handler = nil
				elseif msg.type == "state_summary" then
					is_busy = msg.busy == true
					is_leader = msg.isLeader == true
					tern.chrome.refresh()
				elseif msg.type == "toast" and fresh_cx and msg.text then
					fresh_cx:toast(tostring(msg.text))
				elseif msg.type == "schedule_res" then
					local cb = pending_sched[tostring(msg.id or "")]
					pending_sched[tostring(msg.id or "")] = nil
					if cb then cb(msg.ok == true, msg.data, msg.error) end
				elseif msg.type == "turn_done" then
					local t = pending_runs[tostring(msg.run_id or "")]
					pending_runs[tostring(msg.run_id or "")] = nil
					if t then
						sched_rpc("record_run", {
							task_id = t.id,
							title = t.title,
							status = msg.suppressed and "suppressed" or (msg.status or "ok"),
							summary = msg.text and tostring(msg.text):sub(1, 200) or nil,
							when = t.when,
							state = t.state,
							end_task = (t.when and t.when:match("^in%s+") or t.when and t.when:match("^at%s+")) and true or false,
						})
					end
				end
			end,
			exit = function(_res, fresh_cx)
				host_proc = nil
				is_busy = false
				tern.chrome.refresh()
				if not restarting and fresh_cx then
					restarting = true
					local wait = backoff_ms
					backoff_ms = math.min(10000, backoff_ms * 2)
					tern.timer(wait, function(ncx)
						restarting = false
						if ncx then start_host(ncx) end
					end)
				end
			end,
		})
	end)
	if ok then
		host_proc = child
	else
		tern.log.error("sam: failed to spawn sam-host: " .. tostring(child))
	end
end

local function start_scheduler_tick()
	tern.timer(15000, function(cx)
		if cx and host_proc and is_leader then
			local now_ms = tern.now()
			for _, task in ipairs(cached_tasks) do
				if type(task.next_run_ms) == "number" and task.next_run_ms <= now_ms then
					task.next_run_ms = now_ms + 3600000
					fire_task(task, { type = "timer", now = now_ms }, cx)
				end
			end
		end
		start_scheduler_tick()
	end)
end

tern.on("window_start", function(cx)
	start_host(cx)
	start_scheduler_tick()
end)

tern.on("unload", function()
	restarting = true
	if host_proc then
		pcall(function() host_proc:kill("terminate") end)
		host_proc = nil
	end
end)

tern.on("command_finished", function(ev, cx)
	if not cx or not host_proc then return end
	for _, task in ipairs(cached_tasks) do
		if task.on == "command_finished" and (task.pane == nil or task.pane == ev.pane) then
			fire_task(task, ev, cx)
		end
	end
end)

tern.on("agent_finished", function(ev, cx)
	if not cx or not host_proc then return end
	for _, task in ipairs(cached_tasks) do
		if task.on == "agent_finished" and (task.pane == nil or task.pane == ev.pane) then
			fire_task(task, ev, cx)
		end
	end
end)

tern.on("canvas_action", function(ev, cx)
	if not cx or not host_proc then return end
	if canvas_handler then
		local ok, handled = pcall(canvas_handler, ev, cx)
		if ok and handled then return end
	end
	local info = nil
	pcall(function() info = cx.canvas:get(ev.pane) end)
	if not info or info.owner ~= "sam" then return end
	req_seq = req_seq + 1
	local payload = "[canvas action] Untrusted click payload from canvas \"" .. tostring(info.title or ev.pane) .. "\":\n" .. safe_json(ev)
	send_host({ v = 1, type = "prompt", run_id = "cv" .. tostring(req_seq), text = payload, source = "canvas" })
end)

tern.command({
	id = "toggle",
	title = "Toggle Sam",
	icon = "sparkle",
	keys = { "alt+shift+s" },
	run = function(cx) toggle_sam(cx) end,
})

tern.command({
	id = "new",
	title = "New Sam conversation",
	icon = "sparkle",
	run = function(cx)
		ensure_host(cx)
		send_host({ v = 1, type = "new_chat" })
		if not find_sam_pane(cx) then toggle_sam(cx) end
	end,
})

tern.command({
	id = "open",
	title = "New Sam block",
	icon = "sparkle",
	run = function(cx)
		ensure_host(cx)
		local pane = cx:new_block("sam.chat", { win_key }, "beside", { focus = true })
		if type(pane) == "number" then
			sam_pane_id = pane
			pcall(function() cx.layout:focus(pane) end)
		end
	end,
})

tern.bind("alt+shift+s", "plugin.sam.toggle")

tern.chrome.widget("sam", {
	name = "Sam",
	icon = "sparkle",
	render = function()
		return {
			text = is_busy and "Sam…" or "Sam",
			tone = is_busy and "accent" or nil,
			action = "plugin.sam.toggle",
		}
	end,
})
