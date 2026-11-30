package expo.modules.watchbridge

import android.content.Context
import android.util.Log
import com.xiaomi.xms.wearable.Wearable
import com.xiaomi.xms.wearable.auth.Permission
import com.xiaomi.xms.wearable.message.OnMessageReceivedListener
import com.xiaomi.xms.wearable.node.Node
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class WatchBridgeModule : Module() {
  private var nodeId: String? = null
  private var listener: OnMessageReceivedListener? = null

  private val context: Context?
    get() = appContext.reactContext

  override fun definition() = ModuleDefinition {
    Name("WatchBridge")
    Events("message", "connection")

    AsyncFunction("getNodeId") { promise: Promise ->
      resolveNode(promise, requestPermission = false)
    }

    AsyncFunction("requestPermission") { promise: Promise ->
      resolveNode(promise, requestPermission = true)
    }

    AsyncFunction("send") { payload: Map<String, Any?>, promise: Promise ->
      val ctx = context
      if (ctx == null) {
        promise.reject("E_CONTEXT", "React context is unavailable", null)
        return@AsyncFunction
      }
      withNode(ctx, {
        promise.reject("E_NO_DEVICE", "No connected Xiaomi wearable", null)
      }) { id ->
        try {
          val bytes = JSONObject(payload).toString().toByteArray(Charsets.UTF_8)
          if (bytes.size > 1024) Log.i("WatchBridge", "send ${bytes.size} bytes")
          Wearable.getMessageApi(ctx).sendMessage(id, bytes)
            .addOnSuccessListener { promise.resolve(null) }
            .addOnFailureListener { error ->
              Log.w("WatchBridge", "sendMessage failed", error)
              promise.reject("E_WATCH_SEND", error.message ?: "sendMessage failed", error)
            }
        } catch (error: Exception) {
          Log.w("WatchBridge", "sendMessage encode failed", error)
          promise.reject("E_WATCH_SEND", error.message ?: "sendMessage failed", error)
        }
      }
    }

    AsyncFunction("isWatchAppInstalled") { promise: Promise ->
      val ctx = context
      if (ctx == null) {
        promise.reject("E_CONTEXT", "React context is unavailable", null)
        return@AsyncFunction
      }
      withNode(ctx, {
        promise.resolve(false)
      }) { id ->
        Wearable.getNodeApi(ctx).isWearAppInstalled(id)
          .addOnSuccessListener { installed -> promise.resolve(installed) }
          .addOnFailureListener { error ->
            promise.reject("E_WATCH_APP", error.message ?: "isWearAppInstalled failed", error)
          }
      }
    }

    AsyncFunction("launchWatchApp") { uri: String?, promise: Promise ->
      val ctx = context
      if (ctx == null) {
        promise.reject("E_CONTEXT", "React context is unavailable", null)
        return@AsyncFunction
      }
      withNode(ctx, {
        promise.reject("E_NO_DEVICE", "No connected Xiaomi wearable", null)
      }) { id ->
        Wearable.getNodeApi(ctx).launchWearApp(id, uri ?: "")
          .addOnSuccessListener { promise.resolve(null) }
          .addOnFailureListener { error ->
            promise.reject("E_WATCH_APP", error.message ?: "launchWearApp failed", error)
          }
      }
    }

    AsyncFunction("disconnect") { promise: Promise ->
      val ctx = context
      val id = nodeId
      if (ctx == null || id == null) {
        promise.resolve(null)
      } else {
        try {
          Wearable.getMessageApi(ctx).removeListener(id)
        } catch (error: Exception) {
          Log.w("WatchBridge", "removeListener failed", error)
        }
        listener = null
        nodeId = null
        promise.resolve(null)
      }
    }

    OnStartObserving {
      ensureListener()
    }

    OnStopObserving {
      val ctx = context
      val id = nodeId
      if (ctx != null && id != null) {
        try {
          Wearable.getMessageApi(ctx).removeListener(id)
        } catch (error: Exception) {
          Log.w("WatchBridge", "removeListener failed", error)
        }
      }
      listener = null
    }
  }

  private fun withNode(ctx: Context, onMissing: () -> Unit, block: (String) -> Unit) {
    val id = nodeId
    if (id != null) {
      block(id)
      return
    }
    try {
      Wearable.getNodeApi(ctx).getConnectedNodes()
        .addOnSuccessListener { nodes ->
          val node = nodes.firstOrNull()
          if (node == null) {
            sendEvent("connection", mapOf("connected" to false))
            onMissing()
          } else {
            nodeId = node.id
            Log.i("WatchBridge", "node ${node.id} ${node.name}")
            sendEvent("connection", mapOf("connected" to true, "name" to node.name))
            block(node.id)
          }
        }
        .addOnFailureListener { error ->
          sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "node lookup failed")))
          onMissing()
        }
    } catch (error: Exception) {
      sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "node lookup failed")))
      onMissing()
    }
  }

  private fun resolveNode(promise: Promise, requestPermission: Boolean) {
    val ctx = context
    if (ctx == null) {
      promise.reject("E_CONTEXT", "React context is unavailable", null)
      return
    }
    try {
      Wearable.getNodeApi(ctx).getConnectedNodes()
        .addOnSuccessListener { nodes ->
          val node: Node? = nodes.firstOrNull()
          if (node == null) {
            nodeId = null
            sendEvent("connection", mapOf("connected" to false))
            if (requestPermission) {
              promise.resolve(false)
            } else {
              promise.resolve(null)
            }
            return@addOnSuccessListener
          }
          nodeId = node.id
          Log.i("WatchBridge", "resolved node ${node.id} ${node.name}")
          sendEvent("connection", mapOf("connected" to true, "name" to node.name))
          if (!requestPermission) {
            promise.resolve(node.id)
            return@addOnSuccessListener
          }
          Wearable.getAuthApi(ctx)
            .requestPermission(node.id, Permission.DEVICE_MANAGER, Permission.NOTIFY)
            .addOnSuccessListener { granted ->
              val manager = granted.any { it.name == Permission.DEVICE_MANAGER.name }
              Log.i("WatchBridge", "permission granted=${granted.joinToString { it.name }}")
              promise.resolve(manager)
            }
            .addOnFailureListener { error ->
              promise.reject("E_PERMISSION", error.message ?: "requestPermission failed", error)
            }
        }
        .addOnFailureListener { error ->
          nodeId = null
          sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "node lookup failed")))
          promise.reject("E_NO_DEVICE", error.message ?: "No connected Xiaomi wearable", error)
        }
    } catch (error: Exception) {
      promise.reject("E_NO_DEVICE", error.message ?: "Xiaomi wearable SDK unavailable", error)
    }
  }

  private fun ensureListener() {
    val ctx = context ?: return
    if (listener != null) return
    try {
      Wearable.getNodeApi(ctx).getConnectedNodes()
        .addOnSuccessListener { nodes ->
          val node = nodes.firstOrNull() ?: run {
            sendEvent("connection", mapOf("connected" to false))
            return@addOnSuccessListener
          }
          nodeId = node.id
          val next = OnMessageReceivedListener { _, bytes ->
            try {
              Log.i("WatchBridge", "message ${bytes.size} bytes")
              val text = String(bytes, Charsets.UTF_8)
              sendEvent("message", mapOf("data" to text))
            } catch (error: Exception) {
              Log.w("WatchBridge", "Failed to decode watch message", error)
            }
          }
          Wearable.getMessageApi(ctx).addListener(node.id, next)
            .addOnSuccessListener {
              listener = next
              Log.i("WatchBridge", "listener added ${node.name}")
              sendEvent("connection", mapOf("connected" to true, "name" to node.name))
            }
            .addOnFailureListener { error ->
              sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "listener failed")))
            }
        }
        .addOnFailureListener { error ->
          sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "node lookup failed")))
        }
    } catch (error: Exception) {
      sendEvent("connection", mapOf("connected" to false, "error" to (error.message ?: "SDK unavailable")))
    }
  }
}
