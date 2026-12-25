#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Nyxian 0.11.4 界面文案补充汉化 + 去掉对 CoreCompiler 编译模块的依赖。"""
import os, sys

SIMPLE = {
    "Set Up Signing": "设置签名",
    "Not Now": "以后再说",
    "Select a certificate first.": "请先选择证书。",
    "Enter certificate password": "输入证书密码",
    "Password": "密码",
    "The password and certificate is only used to sign apps on your behave, they stay entirely on your device.": "密码和证书只用于替你给 App 签名，全部保存在你的设备上。",
    "A Unknown issue has happened importing the certificate, please report this issue. (error = \\(status))": "导入证书时发生未知错误，请反馈此问题。（错误码 = \\(status)）",
    "Something went wrong importing the certificate! (\\(error.localizedDescription))": "导入证书时出错！(\\(error.localizedDescription))",
    "Regular File": "普通文件",
    "Directory": "文件夹",
    "Symbolic Link": "符号链接",
    "Socket": "套接字",
    "Character Device": "字符设备",
    "Block Device": "块设备",
    "hidden extension": "隐藏扩展名",
    "This clears caches that were created for performance.": "清除为提升性能而生成的缓存。",
    "Threading in compilation refers to the compiler's ability to perform tasks in parallel like parsing, code generation, and optimization across multiple CPU threads to speed up the build process.": "编译多线程指编译器利用多个 CPU 线程并行执行解析、代码生成和优化等任务，以加快构建速度。",
    "Actions": "操作",
    "Use Threads": "使用线程数",
    "Kernel Extensions": "内核扩展",
    "kernel extension": "内核扩展",
    "Utilities": "实用工具",
    "Credentials": "证书与密码",
    "Icons": "图标",
    "App": "应用",
    "Library": "库",
    "Deployment": "部署",
    "Resources": "资源",
    "Config": "配置",
    "Developer": "开发者",
    "Maintainer": "维护者",
    "Original Nyxian app icons": "Nyxian 原版应用图标",
    "Drawn app icons": "绘制的应用图标",
    "Nyxcat app icons": "Nyxcat 应用图标",
    "Swift Support": "Swift 支持",
    "Opens the file picker": "打开文件选择器",
    "failed to spawn process": "启动进程失败",
    "No key window or root view controller found.": "未找到可用的窗口或根视图控制器。",
    "Failed to remove file: \\(error)": "删除文件失败：\\(error)",
    "All apps, binaries and data containers in the virtual environment will be wiped.": "虚拟环境里的所有应用、二进制文件和数据容器都会被清除。",
    "pressed on list RootCAs": "点击了 RootCAs 列表",
    "PasteBoardServices:Error: Nothing to do here": "PasteBoardServices：错误：没有可执行的操作",
    "Malformed LDE color string: \\(str)": "LDE 颜色字符串格式错误：\\(str)",
    "Unknown color entry format: \\(colorEntry)": "未知的颜色条目格式：\\(colorEntry)",
    "Unknown userInterfaceStyle: \\(traits.userInterfaceStyle)": "未知的界面样式：\\(traits.userInterfaceStyle)",
}

# 多行 / 带引号转义的文案，直接按源码片段替换
BLOCKS = [
    ('''The required NSExtension could not be found.

Make sure the app was installed with its extension intact and that it wasn't removed during signing or installation.

App is now in extension-less mode, meaning apps cannot run within Nyxian until the problem has been resolved.''',
     '''找不到所需的 NSExtension 扩展。

请确认安装时扩展完整保留，没有在签名或安装过程中被移除。

App 现在处于无扩展模式，问题解决前无法在 Nyxian 中运行应用。'''),
    ('''Extension doesn't have the "get-task-allow" entitlement.

Distribution certificates are not supported. You must use a Developer certificate issued by Apple.

The 7 day certificate is a Developer certificate.

App is now in extension-less mode, meaning apps cannot run within Nyxian until the problem has been resolved.''',
     '''扩展缺少 "get-task-allow" 权限。

不支持分发证书，必须使用 Apple 签发的开发者证书。

7 天有效期的证书就是开发者证书。

App 现在处于无扩展模式，问题解决前无法在 Nyxian 中运行应用。'''),
    ('''Nyxian needs a signing certificate to install and launch the apps you build. Without one you can still write and compile code, but you won't be able to run it on this device.''',
     '''Nyxian 需要签名证书才能安装并运行你构建的 App。没有证书也能编写和编译代码，但无法在本机运行。'''),
    ('''"\\(ext.uppercased()) File"''', '''"\\(ext.uppercased()) 文件"'''),
    ('''case .some(.typeSocket):\n                return "Socket"''', '''case .some(.typeSocket):\n                return "套接字"'''),
    # 进程信号说明
    ('"SIGHUP: Hangup detected on controlling terminal"', '"SIGHUP：检测到控制终端挂断"'),
    ('"SIGINT: Interrupt from keyboard"', '"SIGINT：键盘中断"'),
    ('"SIGQUIT: Quit from keyboard"', '"SIGQUIT：键盘退出"'),
    ('"SIGILL: Illegal Instruction"', '"SIGILL：非法指令"'),
    ('"SIGTRAP: Trace/breakpoint trap"', '"SIGTRAP：跟踪/断点陷阱"'),
    ('"SIGABRT: Abort signal"', '"SIGABRT：中止信号"'),
    ('"SIGBUS: Bus error (bad memory access)"', '"SIGBUS：总线错误（内存访问异常）"'),
    ('"SIGFPE: Floating-point exception"', '"SIGFPE：浮点异常"'),
    ('"SIGKILL: Kill signal (forced termination)"', '"SIGKILL：强制结束信号"'),
    ('"SIGUSR1: User-defined signal 1"', '"SIGUSR1：用户自定义信号 1"'),
    ('"SIGSEGV: Segmentation fault (invalid memory reference)"', '"SIGSEGV：段错误（非法内存访问）"'),
    ('"SIGUSR2: User-defined signal 2"', '"SIGUSR2：用户自定义信号 2"'),
    ('"SIGPIPE: Broken pipe"', '"SIGPIPE：管道破裂"'),
    ('"SIGALRM: Timer signal from alarm()"', '"SIGALRM：alarm() 定时器信号"'),
    ('"SIGTERM: Termination signal"', '"SIGTERM：终止信号"'),
    ('"SIGCHLD: Child process stopped or terminated"', '"SIGCHLD：子进程停止或结束"'),
    ('"SIGCONT: Continue if stopped"', '"SIGCONT：继续运行已停止的进程"'),
    ('"SIGSTOP: Stop process"', '"SIGSTOP：暂停进程"'),
    ('"SIGTSTP: Stop typed at terminal"', '"SIGTSTP：终端输入暂停"'),
    ('"SIGTTIN: Terminal input for background process"', '"SIGTTIN：后台进程请求终端输入"'),
    ('"SIGTTOU: Terminal output for background process"', '"SIGTTOU：后台进程请求终端输出"'),
    ('"SIGURG: Urgent condition on socket"', '"SIGURG：套接字紧急条件"'),
    ('"SIGXCPU: CPU time limit exceeded"', '"SIGXCPU：CPU 时间超限"'),
    ('"SIGXFSZ: File size limit exceeded"', '"SIGXFSZ：文件大小超限"'),
    ('"SIGVTALRM: Virtual alarm clock"', '"SIGVTALRM：虚拟闹钟信号"'),
    ('"SIGPROF: Profiling timer expired"', '"SIGPROF：性能分析计时器超时"'),
    ('"SIGWINCH: Window resize signal"', '"SIGWINCH：窗口尺寸变化信号"'),
    ('"SIGSYS: Bad system call"', '"SIGSYS：错误系统调用"'),
    ('"process did exit with code: \\(exitCode)"', '"进程已退出，退出码：\\(exitCode)"'),
    ('"process was killed by signal: \\(signalNumber) (\\(PosixSignal(rawValue: signalNumber)?.description ?? "Unknown"))"', '"进程被信号终止：\\(signalNumber)（\\(PosixSignal(rawValue: signalNumber)?.description ?? "未知")）"'),
    ('"process was stopped by signal: \\(stopSignal) (\\(PosixSignal(rawValue: stopSignal)?.description ?? "Unknown"))"', '"进程被信号暂停：\\(stopSignal)（\\(PosixSignal(rawValue: stopSignal)?.description ?? "未知")）"'),
    # 去掉对 CoreCompiler 编译模块的依赖
    ('import CoreCompiler\n', ''),
    ('let optimCpuCount: Int = (Int)(CCGetMaximumPerformanceCores())', 'let optimCpuCount: Int = max(2, ProcessInfo.processInfo.activeProcessorCount)'),
]

def main():
    if len(sys.argv) < 2:
        print('usage: nyxian_zh_0114_extra.py <src root>'); sys.exit(1)
    root = sys.argv[1]
    changed = 0
    for dp, _, fs in os.walk(os.path.join(root, 'Nyxian', 'UI')):
        if 'Upstream' in dp: continue
        for f in fs:
            if not f.endswith(('.swift', '.m', '.mm', '.h')): continue
            p = os.path.join(dp, f)
            t = open(p, encoding='utf-8', errors='ignore').read()
            o = t
            for a, b in SIMPLE.items():
                t = t.replace('"' + a + '"', '"' + b + '"')
            for a, b in BLOCKS:
                t = t.replace(a, b)
            # 逐文件精确处理多行文案
            if f == 'SceneDelegate.swift':
                t = t.replace('''The required NSExtension could not be found.

Make sure the app was installed with its extension intact and that it wasn't removed during signing or installation.

App is now in extension-less mode, meaning apps cannot run within Nyxian until the problem has been resolved.''',
'''找不到所需的 NSExtension 扩展。

请确认安装时扩展完整保留，没有在签名或安装过程中被移除。

App 现在处于无扩展模式，问题解决前无法在 Nyxian 中运行应用。''')
                t = t.replace('''Extension doesn't have the "get-task-allow" entitlement.

Distribution certificates are not supported. You must use a Developer certificate issued by Apple.

The 7 day certificate is a Developer certificate.

App is now in extension-less mode, meaning apps cannot run within Nyxian until the problem has been resolved.''',
'''扩展缺少 "get-task-allow" 权限。

不支持分发证书，必须使用 Apple 签发的开发者证书。

7 天有效期的证书就是开发者证书。

App 现在处于无扩展模式，问题解决前无法在 Nyxian 中运行应用。''')
                t = t.replace('''Nyxian needs a signing certificate to install and launch the apps you build. Without one you can still write and compile code, but you won't be able to run it on this device.''',
'''Nyxian 需要签名证书才能安装并运行你构建的 App。没有证书也能编写和编译代码，但无法在本机运行。''')
            if f == 'ToolChainViewController.swift':
                t = t.replace('import CoreCompiler\n', '')
                t = t.replace('let optimCpuCount: Int = (Int)(CCGetMaximumPerformanceCores())', 'let optimCpuCount: Int = max(2, ProcessInfo.processInfo.activeProcessorCount)')
            if f == 'FileInfoViewController.swift':
                t = t.replace('"\\(ext.uppercased()) File"', '"\\(ext.uppercased()) 文件"')
            if f == 'ApplicationManagement.swift':
                t = t.replace('notification: "\\"\\(application.localizedName ?? "未知")\\" Is No Longer Available"', 'notification: "「\\(application.localizedName ?? "未知")」已不可用"')
            if t != o:
                open(p, 'w', encoding='utf-8').write(t)
                changed += 1
    print('extra touched files:', changed)

if __name__ == '__main__':
    main()
