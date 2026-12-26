@echo off
chcp 65001 >nul
echo 正在为 智课通 ClassDeck 添加 Windows 防火墙放行规则（Win10 / Win11 通用）...
echo 注意：请右键本脚本选择“以管理员身份运行”。
netsh advfirewall firewall delete rule name="ClassDeck-Classroom-TCP" >nul 2>&1
netsh advfirewall firewall delete rule name="ClassDeck-Discovery-UDP" >nul 2>&1
netsh advfirewall firewall add rule name="ClassDeck-Classroom-TCP" dir=in action=allow protocol=TCP localport=29100 profile=private,domain
netsh advfirewall firewall add rule name="ClassDeck-Discovery-UDP" dir=in action=allow protocol=UDP localport=29101 profile=private,domain
echo 完成！TCP 29100 与 UDP 29101 端口已在局域网防火墙放行。
pause
