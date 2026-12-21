import AppKit
import SwiftUI

@MainActor
final class AuthorityWindowController {
  private let window = ButlerUtilityWindow()

  func show(client: ButlerClient) {
    window.show(title: "Butler Authority & Grants", size: NSSize(width: 560, height: 560)) {
      AuthorityView(client: client) { [weak self] in self?.window.close() }
    }
  }
}

private struct AuthorityView: View {
  let client: ButlerClient
  let close: () -> Void
  @State private var authority: ButlerAuthority?
  @State private var tools: [ButlerTool] = []
  @State private var selectedTool = ""
  @State private var error: String?
  @State private var busy = false
  @State private var loading = false

  private var selectedTier: String {
    tools.first(where: { $0.name == selectedTool })?.tier ?? ""
  }

  private var orderedGrants: [ButlerGrant] {
    (authority?.grants ?? []).sorted {
      if $0.tier != $1.tier { return $0.tier < $1.tier }
      return $0.tool < $1.tool
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        ButlerBrandBadge(size: 34)
        VStack(alignment: .leading, spacing: 4) {
          Text("Authority").font(.system(size: 19, weight: .semibold))
          Text("Auto-T2 default and revocable T1/T2 grants. T3 always needs typed approval.")
            .font(.system(size: 12)).foregroundStyle(ButlerGlass.muted)
        }
        Spacer(minLength: 8)
        Button("Refresh") { Task { await load() } }
          .buttonStyle(GlassButtonStyle())
          .disabled(loading || busy)
      }

      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          GlassCard {
            HStack(alignment: .top, spacing: 12) {
              VStack(alignment: .leading, spacing: 4) {
                Label("Auto-run untainted T2 actions", systemImage: "shield.lefthalf.filled")
                  .font(.system(size: 13, weight: .semibold))
                Text("Default on. Applies to new tasks and clears active task auto mode when turned off. Tainted actions and T3 still ask.")
                  .font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
              }
              Spacer(minLength: 8)
              Toggle("", isOn: Binding(
                get: { authority?.autoT2 ?? false },
                set: { next in Task { await setAutoT2(next) } }
              ))
              .labelsHidden()
              .toggleStyle(.switch)
              .disabled(authority == nil || busy)
              .accessibilityLabel("Auto-run untainted T2 actions")
            }
          }

          GlassCard {
            VStack(alignment: .leading, spacing: 9) {
              Label("Scoped grants", systemImage: "checkmark.shield")
                .font(.system(size: 13, weight: .semibold))
              if loading && authority == nil {
                Text("Loading grants…").font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
              } else if orderedGrants.isEmpty {
                Text("No active grants. T1 and ungranted T2 actions will ask approval.")
                  .font(.system(size: 11)).foregroundStyle(ButlerGlass.muted)
              } else {
                ForEach(orderedGrants) { grant in
                  HStack(spacing: 10) {
                    Text(grant.tier)
                      .font(.system(size: 9, weight: .semibold, design: .monospaced))
                      .foregroundStyle(grant.tier == "T1" ? ButlerGlass.emerald : ButlerGlass.amber)
                      .padding(.horizontal, 6).padding(.vertical, 3)
                      .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
                    VStack(alignment: .leading, spacing: 2) {
                      Text(grant.tool).font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                      Text(grant.source == "default" ? "Default grant" : "Added grant")
                        .font(.system(size: 10)).foregroundStyle(ButlerGlass.muted)
                    }
                    Spacer(minLength: 8)
                    Button("Revoke") { Task { await revoke(grant) } }
                      .buttonStyle(GlassButtonStyle())
                      .disabled(busy)
                      .accessibilityLabel("Revoke \(grant.tier) grant for \(grant.tool)")
                  }
                  .padding(.vertical, 2)
                  if grant.id != orderedGrants.last?.id {
                    Divider().overlay(ButlerGlass.border)
                  }
                }
              }
              Divider().overlay(ButlerGlass.border)
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                  Text("Add grant").font(.system(size: 11, weight: .semibold))
                  Picker("Tool", selection: $selectedTool) {
                    ForEach(tools) { tool in
                      Text("\(tool.name) (\(tool.tier))").tag(tool.name)
                    }
                  }
                  .labelsHidden()
                  .pickerStyle(.menu)
                  .frame(maxWidth: 300, alignment: .leading)
                  .accessibilityLabel("Grant tool")
                }
                Spacer(minLength: 8)
                if !selectedTier.isEmpty {
                  GlassPill(title: selectedTier, color: selectedTier == "T1" ? ButlerGlass.emerald : ButlerGlass.amber)
                }
                Button("Add Grant") { Task { await addGrant() } }
                  .buttonStyle(GlassButtonStyle(primary: true))
                  .disabled(busy || selectedTool.isEmpty || selectedTier.isEmpty)
              }
            }
          }

          if let error {
            Label(AppLogger.scrubSecrets(error), systemImage: "exclamationmark.circle.fill")
              .font(.system(size: 11))
              .foregroundStyle(ButlerGlass.rose)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(10)
              .background(ButlerGlass.rose.opacity(0.11), in: RoundedRectangle(cornerRadius: 10))
              .textSelection(.enabled)
          }

          if let authority {
            Text("Revision \(authority.revision). Changes apply to the next proposal. Pending approvals stay bound to their exact digest.")
              .font(.system(size: 10, design: .monospaced))
              .foregroundStyle(ButlerGlass.muted)
          }
        }
      }

      HStack {
        Spacer()
        Button("Done", action: close).buttonStyle(GlassButtonStyle())
      }
    }
    .padding(.horizontal, 20)
    .padding(.vertical, 16)
    .background { GlassBackdrop() }
    .task { await load() }
  }

  private func load() async {
    loading = true
    defer { loading = false }
    do {
      async let current = client.authority()
      async let listed = client.listTools()
      let (authority, allTools) = try await (current, listed)
      apply(authority: authority, tools: allTools)
      error = nil
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
    }
  }

  private func apply(authority: ButlerAuthority, tools allTools: [ButlerTool]) {
    self.authority = authority
    let grantable = allTools
      .filter { $0.tier == "T1" || $0.tier == "T2" }
      .sorted { lhs, rhs in lhs.tier == rhs.tier ? lhs.name < rhs.name : lhs.tier < rhs.tier }
    tools = grantable
    if selectedTool.isEmpty || !grantable.contains(where: { $0.name == selectedTool }) {
      selectedTool = grantable.first?.name ?? ""
    }
  }

  private func reconcileAfterFailure() async {
    if let latest = try? await client.authority() {
      authority = latest
    }
  }

  private func setAutoT2(_ enabled: Bool) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      authority = try await client.setAutoT2(enabled)
      error = nil
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
      await reconcileAfterFailure()
    }
  }

  private func addGrant() async {
    guard !busy, !selectedTool.isEmpty, !selectedTier.isEmpty else { return }
    busy = true
    defer { busy = false }
    do {
      authority = try await client.addGrant(tool: selectedTool, tier: selectedTier)
      error = nil
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
      await reconcileAfterFailure()
    }
  }

  private func revoke(_ grant: ButlerGrant) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      authority = try await client.revokeGrant(id: grant.id)
      error = nil
    } catch {
      self.error = AppLogger.scrubSecrets(error.localizedDescription)
      await reconcileAfterFailure()
    }
  }
}
