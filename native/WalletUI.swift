import AppKit
import WebKit
import CoreImage
import CoreImage.CIFilterBuiltins

@MainActor final class WalletApp: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let assets: URL?
    private let webDataStore: WKWebsiteDataStore?
    private let openWallet: @MainActor () throws -> WalletCore
    init(assets:URL? = Bundle.main.resourceURL?.appendingPathComponent("GameWeb"),webDataStore:WKWebsiteDataStore? = nil,openWallet:@escaping @MainActor () throws -> WalletCore = {try WalletCore()}) {
        self.assets=assets
        self.webDataStore=webDataStore
        self.openWallet=openWallet
        super.init()
    }

    private var window: NSWindow!
    private let stack = NSStackView()
    private var wallet: WalletCore!
    private var gameView: ArcadeView?
    private var busy = false
    private var status = NSTextField(wrappingLabelWithString:"")
    private var actionable: [NSButton] = []
    private let tabs = NSSegmentedControl(labels:["Wallet","Games","Utilities"],trackingMode:.selectOne,target:nil,action:nil)

    func applicationDidFinishLaunching(_ note: Notification) {
        do { wallet = try openWallet() }
        catch { NSAlert(error:error).runModal(); NSApp.terminate(nil); return }
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:880,height:690),styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
        window.title = "Tevm Arcade"
        window.minSize = NSSize(width:600,height:500)
        window.delegate = self
        let menu = NSMenu()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle:"Quit Tevm Arcade",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let item = NSMenuItem(); item.submenu=appMenu;menu.addItem(item)
        let edit=NSMenu(); for (name,action,key) in [("Cut","cut:","x"),("Copy","copy:","c"),("Paste","paste:","v"),("Select All","selectAll:","a")] {edit.addItem(withTitle:name,action:Selector(action),keyEquivalent:key)}
        let editItem=NSMenuItem(title:"Edit",action:nil,keyEquivalent:"");editItem.submenu=edit;menu.addItem(editItem)
        let viewMenu=NSMenu(title:"View")
        let commands=viewMenu.addItem(withTitle:"Commands…",action:#selector(openCommands),keyEquivalent:"k")
        commands.keyEquivalentModifierMask = [.command]
        commands.target=self
        let viewItem=NSMenuItem(title:"View",action:nil,keyEquivalent:"");viewItem.submenu=viewMenu;menu.addItem(viewItem)
        NSApp.mainMenu=menu
        tabs.target=self;tabs.action = #selector(showTab);tabs.selectedSegment=0
        let container=NSStackView();container.orientation = .vertical;container.alignment = .leading;container.spacing=24
        container.edgeInsets=NSEdgeInsets(top:26,left:30,bottom:26,right:30)
        stack.orientation = .vertical;stack.alignment = .leading;stack.spacing=15
        container.addArrangedSubview(tabs);container.addArrangedSubview(stack)
        let canvas=NSView();canvas.addSubview(container);container.translatesAutoresizingMaskIntoConstraints=false
        NSLayoutConstraint.activate([container.leadingAnchor.constraint(equalTo:canvas.leadingAnchor),container.trailingAnchor.constraint(equalTo:canvas.trailingAnchor),container.topAnchor.constraint(equalTo:canvas.topAnchor)])
        window.contentView=canvas
        showTab();window.center();window.makeKeyAndOrderFront(nil);NSApp.activate(ignoringOtherApps:true)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool { true }
    private func label(_ text:String, size:CGFloat = 14, muted:Bool = false) -> NSTextField {
        let l=NSTextField(wrappingLabelWithString:text);l.font = .systemFont(ofSize:size,weight:size>22 ? .semibold:.regular);l.textColor=muted ? .secondaryLabelColor:.labelColor;l.isSelectable=true
        return l
    }
    private func button(_ name:String,_ action:Selector)-> NSButton {
        let b=NSButton(title:name,target:self,action:action);b.bezelStyle = .rounded;actionable.append(b);return b
    }
    private func row(_ views:[NSView])->NSStackView { let r=NSStackView(views:views);r.orientation = .horizontal;r.spacing=8;return r }
    @objc private func openCommands() {
        guard !busy,NSApp.modalWindow==nil,window.attachedSheet==nil else{return}
        if tabs.selectedSegment==0 {
            tabs.selectedSegment=2
            renderTab(openingCommands:true)
        } else {gameView?.showCommands()}
        if let web=gameView?.web {window.makeFirstResponder(web)}
    }
    @objc private func showTab() {renderTab(openingCommands:false)}
    private func renderTab(openingCommands:Bool) {
        guard !busy else { return }
        for view in stack.arrangedSubviews { stack.removeArrangedSubview(view);view.removeFromSuperview() }
        actionable.removeAll()
        switch tabs.selectedSegment {
        case 1, 2:
            if gameView==nil, let assets {
                gameView=ArcadeView(assets:assets,dataStore:webDataStore,navigateWallet:{[weak self] destination in
                    guard let self,!self.busy else{return};self.tabs.selectedSegment=0;self.showTab()
                    self.performWalletAction(destination)
                },utility:{[weak self] action in
                    guard let self,!self.busy else{return}
                    self.tabs.selectedSegment=0;self.showTab()
                    guard (try? self.wallet.address()) != nil else{return}
                    self.lock(true)
                    switch action {
                    case .wrap(let amount):self.review(asset:"Wrap",recipient:"",amount:amount)
                    case .unwrap(let amount):self.review(asset:"Unwrap",recipient:"",amount:amount)
                    case let .revoke(token,spender):self.review(asset:"Revoke",recipient:spender,amount:"0",contract:token)
                    }
                },transfer:{[weak self] asset,to,units in
                    guard let self,!self.busy else{return}
                    self.tabs.selectedSegment=0;self.showTab()
                    self.transferForm(asset:asset,to:to,amount:units)
                })
            }
            if let gameView {
                stack.addArrangedSubview(gameView.web)
                gameView.web.widthAnchor.constraint(equalTo:window.contentView!.widthAnchor,constant:-60).isActive=true
                gameView.web.heightAnchor.constraint(equalTo:window.contentView!.heightAnchor,constant:-150).isActive=true
                if openingCommands {gameView.showCommands()}
                else {gameView.show(path:tabs.selectedSegment==1 ? "#/games" : "#/")}
            }
        default:
            stack.addArrangedSubview(label("Base wallet",size:30))
            do {
                if let a=try wallet.address() {
                    stack.addArrangedSubview(label("Receive ETH or USDC on Base mainnet",muted:true));stack.addArrangedSubview(label(a,size:17))
                    stack.addArrangedSubview(row([button("Receive",#selector(receive)),button("Copy address",#selector(copyAddress)),button("Send",#selector(sendTransfer)),button("Balances",#selector(refresh))]))
                    stack.addArrangedSubview(button("Export encrypted backup…",#selector(backup)))
                } else { stack.addArrangedSubview(row([button("Create wallet",#selector(create)),button("Restore backup…",#selector(restore)),button("Import private key…",#selector(importKey))])) }
            } catch { stack.addArrangedSubview(label(error.localizedDescription)) }
        }
        status=label("",muted:true);stack.addArrangedSubview(status)
    }
    private func performWalletAction(_ action:String) {
        guard action != "wallet" else{return}
        do{
            let exists=try wallet.address() != nil
            if ["create","import","restore"].contains(action) {
                guard !exists else{status.stringValue="A player wallet already exists.";return}
                switch action {
                case "create": if dialog("Create a player wallet?","The private key will be stored in this Mac’s Keychain.",accept:"Create wallet"){create()}
                case "import":importKey()
                default:restore()
                }
                return
            }
            guard exists else{status.stringValue="Create or restore a player wallet first.";return}
            switch action {
            case "receive":receive()
            case "send":sendTransfer()
            case "copy":copyAddress()
            case "balances":refresh()
            case "backup":backup()
            default:break
            }
        } catch {status.stringValue=error.localizedDescription}
    }
    private func lock(_ value:Bool) { busy=value;tabs.isEnabled = !value;actionable.forEach{$0.isEnabled = !value} }
    @objc private func receive() {
        guard let a=try? wallet.address() else{return}
        let qr=CIFilter.qrCodeGenerator();qr.message=Data(("ethereum:"+a+"@8453").utf8)
        let alert=NSAlert();alert.messageText="Receive on Base";alert.informativeText=a+"\n\nETH or native USDC · chain 8453"
        if let image=qr.outputImage?.transformed(by:CGAffineTransform(scaleX:5,y:5)),let cg=CIContext().createCGImage(image,from:image.extent) {
            let view=NSImageView(frame:NSRect(x:0,y:0,width:230,height:230));view.image=NSImage(cgImage:cg,size:NSSize(width:image.extent.width,height:image.extent.height));alert.accessoryView=view
        }
        alert.addButton(withTitle:"Done");alert.addButton(withTitle:"Copy address")
        if alert.runModal() == .alertSecondButtonReturn {copyAddress()}
    }
    @objc private func copyAddress(){do {guard let a=try wallet.address() else{return};NSPasteboard.general.clearContents();NSPasteboard.general.setString(a,forType:.string);status.stringValue="Address copied."}catch {status.stringValue=error.localizedDescription}}
    @objc private func create(){do{_=try wallet.create();showTab();status.stringValue="Wallet created. Export a backup before depositing funds."}catch{status.stringValue=error.localizedDescription}}
    @objc private func refresh(){guard !busy else{return};lock(true);status.stringValue="Reading Base…";Task{@MainActor in defer{lock(false)};do{status.stringValue=try await wallet.balances()}catch{status.stringValue=error.localizedDescription}}}
    private func dialog(_ title:String, _ text:String, fields:[NSView] = [], accept:String)->Bool {
        let alert=NSAlert();alert.messageText=title;alert.informativeText=text
        let cancel=alert.addButton(withTitle:"Cancel");cancel.keyEquivalent="\r"
        let ok=alert.addButton(withTitle:accept);ok.keyEquivalent=""
        if !fields.isEmpty {
            let group=NSStackView(views:fields);group.orientation = .vertical;group.alignment = .leading;group.spacing=8
            group.frame=NSRect(x:0,y:0,width:390,height:max(40,fields.count*36));alert.accessoryView=group
            for field in fields {field.widthAnchor.constraint(equalToConstant:390).isActive=true}
        }
        return alert.runModal() == .alertSecondButtonReturn
    }
    @objc private func backup(){
        guard !busy else{return};lock(true);defer{lock(false)}
        let password=NSSecureTextField(),repeatPassword=NSSecureTextField()
        password.placeholderString="New backup password · at least 12 characters";repeatPassword.placeholderString="Repeat backup password"
        defer{password.stringValue="";repeatPassword.stringValue=""}
        guard dialog("Export encrypted backup","Keep the password separately. Both the file and password are needed to restore your wallet.",fields:[password,repeatPassword],accept:"Choose file…") else{return}
        guard password.stringValue==repeatPassword.stringValue else{status.stringValue="Passwords differ.";return}
        let panel=NSSavePanel();panel.nameFieldStringValue="Tevm-Arcade-wallet.json";panel.canCreateDirectories=true
        guard panel.runModal() == .OK,let url=panel.url else{return}
        do{
            let data=try wallet.exportBackup(password:password.stringValue)
            let fd=Darwin.open(url.path,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0o600)
            guard fd>=0 else{throw WalletError("Choose a new backup filename.")}
            let handle=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
            do{try handle.write(contentsOf:data);try handle.synchronize();try handle.close()}
            catch{try? handle.close();try? FileManager.default.removeItem(at:url);throw error}
            status.stringValue="Encrypted backup saved."
        }catch{status.stringValue=error.localizedDescription}
    }
    @objc private func importKey(){
        guard !busy else{return};lock(true)
        let field=NSSecureTextField();field.placeholderString="32-byte Ethereum private key";defer{field.stringValue=""}
        guard dialog("Import a player wallet","Enter the private key in this native window.",fields:[field],accept:"Import") else{lock(false);return}
        do{_=try wallet.importPlayerKey(field.stringValue);lock(false);showTab();status.stringValue="Player wallet imported."}
        catch{lock(false);status.stringValue=error.localizedDescription}
    }
    @objc private func restore(){
        guard !busy else{return};lock(true)
        let panel=NSOpenPanel();panel.canChooseDirectories=false;panel.allowsMultipleSelection=false
        guard panel.runModal() == .OK,let url=panel.url else{lock(false);return}
        let password=NSSecureTextField();password.placeholderString="Backup password";defer{password.stringValue=""}
        guard dialog("Restore wallet","Open the selected encrypted backup on this Mac.",fields:[password],accept:"Restore") else {lock(false);return}
        do{let file=try FileHandle(forReadingFrom:url);defer{try? file.close()};let bytes=try file.read(upToCount:8193) ?? Data()
            _=try wallet.recover(backup:bytes,password:password.stringValue);lock(false);showTab();status.stringValue="Wallet restored."
        }catch{lock(false);status.stringValue=error.localizedDescription}
    }
    @objc private func sendTransfer(){transferForm(asset:"ETH",to:"",amount:"")}
    private func transferForm(asset defaultAsset:String,to defaultTo:String,amount defaultAmount:String){
        guard !busy else{return};lock(true)
        let currency=NSPopUpButton();currency.addItems(withTitles:["ETH","USDC"]);currency.selectItem(withTitle:defaultAsset)
        let to=NSTextField(),amount=NSTextField();to.placeholderString="Recipient · 0x…";amount.placeholderString="Amount";to.stringValue=defaultTo;amount.stringValue=defaultAmount
        guard dialog("Send on Base","",fields:[currency,to,amount],accept:"Review") else{lock(false);return}
        let asset=currency.titleOfSelectedItem ?? "",recipient=to.stringValue,units=amount.stringValue
        review(asset:asset,recipient:recipient,amount:units)
    }
    private func review(asset:String,recipient:String,amount:String,contract:String="") {
        status.stringValue="Simulating on Base…"
        Task{@MainActor in
            defer{lock(false)}
            do {
                let q=try await wallet.prepare(asset:asset,recipient:recipient,amount:amount,contract:contract)
                let title:String,role:String
                switch q.asset {
                case "Revoke":title="Set this token allowance to zero?";role="Spender"
                case "Wrap":title="Wrap "+q.amount+" ETH into WETH?";role="WETH credited to"
                case "Unwrap":title="Unwrap "+q.amount+" WETH into ETH?";role="ETH returned to"
                default:title="Send "+q.amount+" "+q.asset+"?";role="Recipient"
                }
                var lines=["Network   "+q.chain,"From   "+q.from,role+"   "+q.recipient,"Destination   "+q.destination,"Asset   "+q.token]
                if q.asset=="Revoke"{lines.append("Current allowance (raw units, hex)   "+q.allowance);lines.append("New allowance   0")}
                lines += ["Gas limit   "+q.gas,"Fee cap   "+q.price,"Maximum execution fee   "+q.maxFee,"Estimated L1 data fee   "+q.l1Estimate,"Nonce   "+q.nonce,"Call data   "+q.data]
                let info=lines.joined(separator:"\n")
                guard dialog(title,info,accept:"Sign and send") else{status.stringValue="Transfer cancelled.";return}
                let hash=try await wallet.send(q);status.stringValue="Submitted to Base: "+hash
            } catch {status.stringValue=error.localizedDescription}
        }
    }
}
#if !NATIVE_APP_TESTS
@main struct ArcadeMain {
    @MainActor static func main(){
        let app=NSApplication.shared;app.setActivationPolicy(.regular)
        let delegate=WalletApp();app.delegate=delegate
        withExtendedLifetime(delegate) {app.run()}
    }
}
#endif
