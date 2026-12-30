// 在 AutoJs6 中运行：播放指定歌单，到时间后自动暂停
// 默认值，之后在启动提示的“设置”里修改
var DEFAULT_PLAYLISTS = [{ name: "睡前", id: "588606715" }];
var DEFAULT_MINUTES = 30;

var LOG_FILE = "/sdcard/脚本/nightmare_log.txt";

function log(message) {
    var line = new Date().toLocaleString() + "  " + message;
    console.log(line);
    try {
        files.ensureDir(LOG_FILE);
        files.append(LOG_FILE, line + "\n");
    } catch (e) {
        console.warn("日志写入失败：" + e);
    }
}

// 记录未捕获的错误，否则应用直接退出时看不到原因
function safe(fn) {
    return function () {
        try {
            fn();
        } catch (e) {
            // 被新一次触发结束时不算错误
            if (String(e).indexOf("Interrupted") >= 0) throw e;
            var detail = "错误：" + e + (e.lineNumber ? "（第 " + e.lineNumber + " 行）" : "") + "\n" + (e.stack || "");
            log(detail);
            setClip(detail);
            toast("出错了，已记录并复制：" + e);
            sleep(3000);
        }
    };
}

var store, playlists, current, minutes;

// 记录脚本何时退出，便于排查中途结束
events.on("exit", function () {
    log("脚本结束");
});

safe(main)();
// 打包应用在上一个脚本结束前会忽略新的启动，所以主脚本必须马上退出
exit();

function main() {
    log("启动");
    importClass(android.view.KeyEvent);

    store = storages.create("nightmare");
    playlists = store.get("playlists", DEFAULT_PLAYLISTS);
    current = store.get("current", 0);
    minutes = store.get("minutes", DEFAULT_MINUTES);

    if (context.getSystemService("keyguard").isKeyguardLocked()) return playLocked();

    log("显示启动提示");
    // 打包应用的启动页约 0.2 秒后自动关闭；弹窗若挂在它上面，关弹窗时会崩溃
    sleep(1000);
    // 按钮回调在界面线程，不能在里面查找控件，所以只记录选择
    var choice = null;
    var prompt = dialogs.build({
        title: playlists[current].name + " · " + minutes + " 分钟",
        content: "3 秒后自动播放",
        positive: "立即播放",
        negative: "设置",
        cancelable: false
    }).on("positive", function () {
        choice = "play";
    }).on("negative", function () {
        choice = "settings";
    });
    prompt.show();
    for (var i = 0; i < 30 && !choice; i++) sleep(100);
    prompt.dismiss();

    if (choice == "settings") openSettings();
    else play();
}

function openSettings() {
    while (true) {
        var choice = dialogs.select("设置", [
            "开始播放",
            "关闭时间：" + minutes + " 分钟",
            "切换歌单：" + playlists[current].name,
            "添加歌单"
        ]);
        if (choice == 0) return play();
        if (choice == 1) changeMinutes();
        else if (choice == 2) switchPlaylist();
        else if (choice == 3) addPlaylist();
        else return;
    }
}

function changeMinutes() {
    var input = dialogs.rawInput("多少分钟后暂停", String(minutes));
    if (input === null) return;
    var value = Number(input);
    if (!(value > 0)) return toast("请输入大于 0 的数字");
    minutes = value;
    store.put("minutes", minutes);
}

function switchPlaylist() {
    var index = dialogs.select("选择歌单", playlists.map(function (p) { return p.name; }));
    if (index < 0) return;
    current = index;
    store.put("current", current);
}

function addPlaylist() {
    var link = dialogs.rawInput("粘贴歌单分享链接", "");
    if (link === null) return;
    var match = String(link).match(/[?&]id=(\d+)|playlist\/(\d+)|^\s*(\d+)\s*$/);
    if (!match) return toast("没有识别到歌单 ID，请粘贴带 id= 的完整链接");
    var name = dialogs.rawInput("给歌单起个名字", "");
    if (!name) return;
    playlists.push({ name: String(name), id: match[1] || match[2] || match[3] });
    current = playlists.length - 1;
    store.put("playlists", playlists);
    store.put("current", current);
}

// 有 WRITE_SECURE_SETTINGS 权限时自己重开无障碍，不跳设置页、不无限等待
function ensureAccessibility() {
    if (auto.isRunning()) return true;
    if (context.checkSelfPermission("android.permission.WRITE_SECURE_SETTINGS") == 0) auto.enable();
    for (var i = 0; i < 30 && !auto.isRunning(); i++) sleep(100);
    return auto.isRunning();
}

function play() {
    var canClick = ensureAccessibility();
    log("打开歌单 " + playlists[current].id);
    app.startActivity({
        action: "android.intent.action.VIEW",
        data: "orpheus://playlist/" + playlists[current].id + "?autoplay=1",
        packageName: "com.netease.cloudmusic"
    });

    if (!canClick) {
        log("无障碍未开启，改用播放键");
        toast("无障碍未开启，继续播放上次内容");
        sleep(3000);
        sendMediaKey(KeyEvent.KEYCODE_MEDIA_PLAY);
        return startTimer();
    }

    // autoplay 参数不一定生效，等歌单页出现后点“播放全部”
    var button = packageName("com.netease.cloudmusic").textContains("播放全部").findOne(15000)
        || packageName("com.netease.cloudmusic").descContains("播放全部").findOne(3000);
    if (!button) {
        log("没有找到“播放全部”按钮");
        toast("没有找到“播放全部”按钮");
        return;
    }
    sleep(500);
    var bounds = button.bounds();
    log("点击“播放全部”：" + click(bounds.centerX(), bounds.centerY()));

    startTimer();
}

// 锁屏时点不到网易云界面，只能让它继续播放上次的内容
function playLocked() {
    log("锁屏中，继续播放上次内容");
    sendMediaKey(KeyEvent.KEYCODE_MEDIA_PLAY);
    startTimer();
}

// 计时放在独立的子脚本里，主脚本退出后它继续运行
function startTimer() {
    var name = "nightmare-timer";
    // 结束上一次的计时，避免旧计时提前暂停
    engines.all().forEach(function (e) {
        if (String(e.getSource().getName()).indexOf(name) >= 0) e.forceStop();
    });
    engines.execScript(name, [
        "sleep(" + minutes * 60 * 1000 + ");",
        "importClass(android.view.KeyEvent);",
        "files.append(" + JSON.stringify(LOG_FILE) + ", new Date().toLocaleString() + '  时间到，暂停播放\\n');",
        sendMediaKey.toString(),
        "sendMediaKey(KeyEvent.KEYCODE_MEDIA_PAUSE);"
    ].join("\n"));
    log(minutes + " 分钟后暂停");
}

function sendMediaKey(code) {
    var audio = context.getSystemService("audio");
    audio.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, code));
    audio.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, code));
}
