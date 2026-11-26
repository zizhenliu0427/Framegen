local mp = require 'mp'
local msg = require 'mp.msg'
local label = 'framegen_auto'
local script = assert(os.getenv('FRAMEGEN_MPV_SCRIPT'))
local height_limit = tonumber(os.getenv('FRAMEGEN_MPV_WORK_HEIGHT'))
local max_factor = tonumber(os.getenv('FRAMEGEN_MPV_MAX_FACTOR')) or 4
local active, applied, baseline, ceiling, penalty, bad, calm, retry

local function reset()
    active, applied, baseline, ceiling = false, nil, nil, nil
    penalty, bad, calm, retry = 0, 0, 0, 6
end
reset()

local function apply(factor, height)
    local key = factor .. 'x' .. height
    if applied == key then return end
    local filters = mp.get_property_native('vf', {})
    local index = #filters + 1
    for i, filter in ipairs(filters) do
        if filter.label == label then index = i; break end
    end
    if factor > 1 then
        filters[index] = { name='vapoursynth', label=label, enabled=true, params={
            file=script, ['buffered-frames']='8', ['concurrent-frames']='4', ['user-data']=key,
        }}
    elseif index <= #filters then
        table.remove(filters, index)
    else
        applied = key
        return
    end
    local ok, err = mp.set_property_native('vf', filters)
    if not ok then
        msg.error('Could not change Framegen filter: ' .. tostring(err))
        active = false
        return
    end
    baseline, applied = nil, key
    msg.info(factor == 1 and 'Framegen Auto 1x, original frames' or
        string.format('Framegen Auto %dx, interpolation short side %d', factor, height))
end

local function selections(source, display, short)
    local top = math.min(max_factor, display >= 3.92*source and 4 or (display >= 1.96*source and 2 or 1))
    local max_height = math.min(short, height_limit == 0 and short or (height_limit or 1080))
    local list = {}
    if top > 1 then
        table.insert(list, {top, max_height})
        for _, height in ipairs({1080, 720}) do
            if height < max_height then table.insert(list, {top, height}) end
        end
        if top == 4 then table.insert(list, {2, math.min(max_height, 720)}) end
    end
    table.insert(list, {1, 0})
    return list
end

local function update()
    if not active then return end
    local track = mp.get_property_native('current-tracks/video') or {}
    local fps = mp.get_property_number('container-fps') or track['demux-fps']
    local w = mp.get_property_number('video-params/w') or track['demux-w']
    local h = mp.get_property_number('video-params/h') or track['demux-h']
    if not fps or fps <= 0 or not w or not h or math.min(w,h) <= 0 then return end
    local speed = mp.get_property_number('speed', 1)
    local hz = mp.get_property_number('display-fps-override', 0)
    if hz <= 0 then hz = mp.get_property_number('display-fps', 0) end
    if hz <= 0 then hz = mp.get_property_number('estimated-display-fps', 0) end
    if hz <= 0 then hz = 60 end
    local choices = selections(fps*speed, hz, math.min(w,h))
    local top = choices[1][1] .. 'x' .. choices[1][2]
    if top ~= ceiling then
        ceiling, penalty, bad, calm, baseline, retry = top, 0, 0, 0, nil, 6
    end
    local index = math.min(1+penalty, #choices)
    local factor = choices[index][1]
    local pos = mp.get_property_number('time-pos')
    if not pos or mp.get_property_bool('pause') or mp.get_property_bool('seeking') or
       mp.get_property_bool('paused-for-cache') or mp.get_property_bool('core-idle') then
        baseline, bad, calm = nil, 0, 0
    else
        local now = mp.get_time()
        local drops = mp.get_property_number('frame-drop-count',0) + mp.get_property_number('decoder-frame-drop-count',0)
        if not baseline then
            baseline = {t=now, pos=pos, drops=drops}
        elseif now-baseline.t >= 1.5 then
            local elapsed, advance = now-baseline.t, (pos-baseline.pos)/speed
            local lost = (drops-baseline.drops) / math.max(1, elapsed*fps*speed*factor)
            baseline = {t=now, pos=pos, drops=drops}
            if elapsed > 3 or advance <= 0 or advance > elapsed*1.5 or lost < 0 then
                bad, calm = 0, 0
            elseif advance < elapsed*.83 or lost > .12 then
                bad, calm = bad+1, 0
                if bad >= 2 and index < #choices then
                    index, bad, retry = index+1, 0, math.min(24,retry+2)
                end
            elseif advance > elapsed*.93 and lost < .03 then
                calm, bad = calm+1, 0
                if calm >= retry and index > 1 then index, calm = index-1, 0 end
            else
                bad, calm = 0, 0
            end
        end
    end
    penalty = index-1
    apply(choices[index][1], choices[index][2])
end

mp.register_event('file-loaded', function() reset(); active = true; update() end)
mp.register_event('end-file', function()
    if applied and applied ~= '1x0' then apply(1, 0) end
    reset()
end)
mp.register_event('seek', function() baseline, bad, calm = nil, 0, 0 end)
mp.observe_property('video-params', 'native', update)
mp.observe_property('speed', 'number', update)
mp.observe_property('display-fps', 'number', update)
mp.add_periodic_timer(0.5, update)
