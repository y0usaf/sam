local ui = tern.ui

local UI_CLIENT = tern.getenv("SAM_UI_CLIENT") or (tern.plugin.dir .. "/bin/sam-ui-client")
if not tern.fs.exists(UI_CLIENT) then
	UI_CLIENT = "sam-ui-client"
end

local function send_cmd(state, obj)
	if state.proc then
		pcall(function()
			state.proc:write(tern.json.encode(obj) .. "\n")
		end)
	end
end

local function clamp(n, lo, hi)
	if n < lo then return lo end
	if n > hi then return hi end
	return n
end

local function prev_utf8(s, pos)
	if pos <= 0 then return 0 end
	local i = pos - 1
	while i > 0 do
		local b = string.byte(s, i + 1)
		if not b or b < 0x80 or b >= 0xC0 then break end
		i = i - 1
	end
	return i
end

local function next_utf8(s, pos)
	local len = #s
	if pos >= len then return len end
	local i = pos + 1
	while i < len do
		local b = string.byte(s, i + 1)
		if not b or b < 0x80 or b >= 0xC0 then break end
		i = i + 1
	end
	return i
end

local function push_undo(state)
	table.insert(state.undo, { draft = state.draft, cursor = state.cursor })
	if #state.undo > 64 then
		table.remove(state.undo, 1)
	end
end

local function sel_range(state)
	if state.anchor == nil or state.anchor == state.cursor then return nil, nil end
	local a = clamp(state.anchor, 0, #state.draft)
	local b = clamp(state.cursor, 0, #state.draft)
	if a > b then a, b = b, a end
	return a, b
end

local function replace_range(state, a, b, ins)
	push_undo(state)
	local before = string.sub(state.draft, 1, a)
	local after = string.sub(state.draft, b + 1)
	state.draft = before .. ins .. after
	state.cursor = a + #ins
	state.anchor = nil
end

local function insert_text(state, txt)
	local a, b = sel_range(state)
	if a then
		replace_range(state, a, b, txt)
	else
		local c = clamp(state.cursor, 0, #state.draft)
		replace_range(state, c, c, txt)
	end
end

local function submit_draft(state, cx, override_text)
	local text = tostring(override_text or state.draft or "")
	if not text:match("%S") then return false end
	if override_text == nil then
		state.draft = ""
		state.cursor = 0
		state.anchor = nil
		state.undo = {}
	end
	send_cmd(state, { v = 1, type = "send", text = text })
	cx:render()
	return true
end

local function make_header(state)
	local avatar = ui.el("span", { class = "cb-avatar" }, {
		ui.el("span", { class = "cy-blob a" }),
		ui.el("span", { class = "cy-blob b" }),
		ui.el("span", { class = "cy-blob c" }),
	})
	local sub = "Your assistant in Tern"
	if not state.connected then
		sub = "Connecting to Sam…"
	elseif state.busy then
		sub = "Thinking…"
	end
	local tag = ui.el("div", { class = "cb-tag" }, {
		ui.el("div", { class = "cb-name", text = "Sam" }),
		ui.el("div", { class = "cb-sub", text = sub }),
	})
	return ui.col({
		ui.el("div", { class = "cb-who" }, { avatar, tag }),
	})
end

local function make_tool_pills(tools)
	if not tools or #tools == 0 then return nil end
	local items = {}
	for i, t in ipairs(tools) do
		local badge = t.status == "running" and "…" or (t.status == "error" and "✕" or "✓")
		table.insert(items, ui.el("div", {
			key = "tool-" .. tostring(i) .. "-" .. tostring(t.id or i),
			class = "sam-step " .. tostring(t.status or "ok"),
			text = badge .. " " .. tostring(t.name or "tool"),
		}))
	end
	return ui.el("div", { class = "cy-steps" }, items)
end

local function make_transcript(state)
	local rows = {}
	if #state.messages == 0 and (state.streaming == nil or state.streaming == "") and not state.busy then
		table.insert(rows, ui.el("div", {
			key = "empty",
			class = "cb-empty",
			text = "Ask about what's on screen, or have Sam open, read and type into your blocks.",
		}))
	end
	local turns = {}
	local prev_ts = nil
	for i, m in ipairs(state.messages) do
		if type(m.ts) == "number" and (prev_ts == nil or (m.ts - prev_ts) >= 900000) then
			local ok_t, lbl = pcall(os.date, "%H:%M", math.floor(m.ts / 1000))
			if ok_t and lbl then
				table.insert(turns, ui.el("div", { key = "ts-" .. tostring(i), class = "cb-time", text = lbl }))
			end
			prev_ts = m.ts
		end
		local key = tostring(m.id or ("m" .. tostring(i)))
		if m.role == "notice" then
			table.insert(turns, ui.el("div", { key = key, class = "cb-notice", text = tostring(m.text or "") }))
		elseif m.role == "user" then
			table.insert(turns, ui.el("div", { key = key, class = "cb-turn arrive", chatPart = "user" }, {
				ui.el("div", { class = "cb-side out" }, {
					ui.el("div", { class = "cb-row" }, {
						ui.el("div", { class = "cb-bubble tail", text = tostring(m.text or "") }),
					}),
				}),
			}))
		else
			local parts = {}
			local pills = make_tool_pills(m.tools)
			if pills then table.insert(parts, pills) end
			table.insert(parts, ui.el("div", { class = "cb-bubble cb-reply tail" }, {
				ui.md(tostring(m.text or ""), { run = false }),
			}))
			table.insert(turns, ui.el("div", { key = key, class = "cb-turn arrive", chatPart = "assistant" }, {
				ui.el("div", { class = "cb-side in" }, parts),
			}))
		end
	end
	if state.busy then
		local parts = {}
		local pills = make_tool_pills(state.activeTools)
		if pills then table.insert(parts, pills) end
		if state.streaming and state.streaming ~= "" then
			table.insert(parts, ui.el("div", { class = "cb-bubble cb-reply tail" }, {
				ui.md(state.streaming, { run = false }),
			}))
		else
			table.insert(parts, ui.el("div", { class = "cb-typing" }, {
				ui.el("span", {}),
				ui.el("span", {}),
				ui.el("span", {}),
			}))
		end
		table.insert(turns, ui.el("div", { key = "streaming", class = "cb-turn arrive", chatPart = "assistant" }, {
			ui.el("div", { class = "cb-side in" }, parts),
		}))
	end
	if #turns > 0 then
		table.insert(rows, ui.el("div", { key = "list", class = "cb-list" }, turns))
	end
	if state.error and state.error ~= "" then
		table.insert(rows, ui.el("div", { key = "err", class = "cb-error", text = state.error }))
	end
	return ui.col({
		ui.el("div", { class = "cb-log" }, rows),
	})
end

local function make_composer(state)
	local action_btn
	if state.busy then
		action_btn = ui.el("button", {
			key = "stop",
			class = "cb-btn cb-stop",
			title = "Stop Sam",
			actions = { click = "stop" },
		}, { ui.el("span", { class = "cb-square" }) })
	else
		action_btn = ui.el("button", {
			key = "send",
			class = "cb-btn cb-send",
			title = "Send",
			text = "↑",
			actions = { click = "send_btn" },
		})
	end
	local ed_props = {
		key = "ed",
		text = state.draft,
		value = state.draft,
		cursor = clamp(state.cursor, 0, #state.draft),
		focused = true,
		placeholder = "Ask Sam…",
		sendable = true,
		composerPart = "editor",
	}
	if state.anchor ~= nil then
		ed_props.anchor = clamp(state.anchor, 0, #state.draft)
	end
	return ui.node("col", { composerPart = "root" }, {
		ui.el("div", { class = "cb-bar" }, {
			ui.el("div", { class = "cb-field" }, {
				ui.el("div", { class = "cb-editor" }, {
					ui.node("editor", ed_props),
				}),
				action_btn,
			}),
		}),
	})
end

tern.block.define("chat", {
	mode = "inline",
	font = "sans",
	features = { "edit", "undo", "send" },

	init = function(cx, args, saved)
		local win_key = (args and args[1]) or (saved and saved.win_key) or "main"
		local state = {
			win_key = win_key,
			connected = false,
			busy = false,
			model = "",
			messages = {},
			streaming = "",
			activeTools = {},
			error = nil,
			draft = "",
			cursor = 0,
			anchor = nil,
			undo = {},
			proc = nil,
		}
		local ok, child = pcall(function()
			return tern.process.spawn({ UI_CLIENT, win_key }, {
				split = "lines",
				stdout = function(line)
					local pok, msg = pcall(tern.json.decode, line)
					if not pok or type(msg) ~= "table" or msg.v ~= 1 then return end
					if msg.type == "snapshot" then
						state.connected = msg.connected == true
						state.busy = msg.busy == true
						state.model = tostring(msg.model or "")
						state.messages = type(msg.messages) == "table" and msg.messages or {}
						state.streaming = tostring(msg.streaming or "")
						state.activeTools = type(msg.activeTools) == "table" and msg.activeTools or {}
						state.error = msg.error
						cx:status(state.busy and "working" or nil)
						cx:render()
					end
				end,
				exit = function()
					state.connected = false
					state.proc = nil
					cx:status(nil)
					cx:render()
				end,
			})
		end)
		if ok then
			state.proc = child
		else
			state.error = "Failed to start sam-ui-client: " .. tostring(child)
		end
		return state
	end,

	title = function(_state)
		return "Sam"
	end,

	view = function(state, _cx)
		return {
			layer = make_header(state),
			main = make_transcript(state),
			dock = make_composer(state),
		}
	end,

	event = function(state, ev, cx)
		if ev.ev == "edit" then
			if type(ev.value) == "string" then
				push_undo(state)
				state.draft = ev.value
			end
			if type(ev.cursor) == "number" then
				state.cursor = clamp(ev.cursor, 0, #state.draft)
			else
				state.cursor = clamp(state.cursor, 0, #state.draft)
			end
			if type(ev.anchor) == "number" then
				state.anchor = clamp(ev.anchor, 0, #state.draft)
			else
				state.anchor = nil
			end
			cx:render()
			return
		end
		if ev.ev == "undo" then
			local prev = table.remove(state.undo)
			if prev then
				state.draft = prev.draft
				state.cursor = clamp(prev.cursor, 0, #state.draft)
				state.anchor = nil
				cx:render()
			end
			return
		end
		if ev.ev == "send" then
			submit_draft(state, cx, ev.text)
			return
		end
		if ev.ev == "activate" then
			submit_draft(state, cx)
			return
		end
		if ev.ev == "action" then
			if ev.act == "send_btn" then
				submit_draft(state, cx)
			elseif ev.act == "stop" then
				send_cmd(state, { v = 1, type = "stop" })
			elseif ev.act == "new_chat" then
				send_cmd(state, { v = 1, type = "new_chat" })
			end
		end
	end,

	key = function(state, key, cx)
		if key.name == "escape" and state.busy then
			send_cmd(state, { v = 1, type = "stop" })
			return true
		end
		if key.name == "enter" then
			if key.shift then
				insert_text(state, "\n")
				return true
			end
			if not key.ctrl and not key.alt and not key.meta then
				submit_draft(state, cx)
				return true
			end
		end
		if key.name == "paste" and type(key.text) == "string" and key.text ~= "" then
			insert_text(state, key.text)
			return true
		end
		if key.name == "backspace" then
			local a, b = sel_range(state)
			if a then
				replace_range(state, a, b, "")
				return true
			end
			local c = clamp(state.cursor, 0, #state.draft)
			if c > 0 then
				replace_range(state, prev_utf8(state.draft, c), c, "")
				return true
			end
			return false
		end
		if key.name == "delete" then
			local a, b = sel_range(state)
			if a then
				replace_range(state, a, b, "")
				return true
			end
			local c = clamp(state.cursor, 0, #state.draft)
			if c < #state.draft then
				replace_range(state, c, next_utf8(state.draft, c), "")
				return true
			end
			return false
		end
		if key.name == "left" and not key.ctrl and not key.alt and not key.meta then
			local c = clamp(state.cursor, 0, #state.draft)
			if key.shift then
				state.anchor = state.anchor or c
			else
				state.anchor = nil
			end
			state.cursor = prev_utf8(state.draft, c)
			return true
		end
		if key.name == "right" and not key.ctrl and not key.alt and not key.meta then
			local c = clamp(state.cursor, 0, #state.draft)
			if key.shift then
				state.anchor = state.anchor or c
			else
				state.anchor = nil
			end
			state.cursor = next_utf8(state.draft, c)
			return true
		end
		if key.name == "home" then
			state.anchor = key.shift and (state.anchor or state.cursor) or nil
			state.cursor = 0
			return true
		end
		if key.name == "end" then
			state.anchor = key.shift and (state.anchor or state.cursor) or nil
			state.cursor = #state.draft
			return true
		end
		if key.ctrl and not key.alt and not key.meta then
			if key.name == "a" then
				state.anchor = 0
				state.cursor = #state.draft
				return true
			elseif key.name == "u" then
				if #state.draft > 0 then
					replace_range(state, 0, #state.draft, "")
					return true
				end
				return false
			elseif key.name == "w" then
				local c = clamp(state.cursor, 0, #state.draft)
				if c > 0 then
					local pre = string.sub(state.draft, 1, c)
					local trimmed = pre:gsub("%S*%s*$", "")
					replace_range(state, #trimmed, c, "")
					return true
				end
				return false
			elseif key.name == "z" then
				local prev = table.remove(state.undo)
				if prev then
					state.draft = prev.draft
					state.cursor = clamp(prev.cursor, 0, #state.draft)
					state.anchor = nil
					return true
				end
				return false
			end
		end
		if type(key.text) == "string" and key.text ~= "" and not key.ctrl and not key.alt and not key.meta then
			insert_text(state, key.text)
			return true
		end
		return false
	end,

	save = function(state)
		return { win_key = state.win_key }
	end,
})
