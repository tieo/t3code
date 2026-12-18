package com.margelo.nitro.renderer

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.View.MeasureSpec
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NitroPixelsTest {
  @Test
  fun replacingTextRepaintsTheDraftAndClampsTheCaret() {
    val controller = Robolectric.buildActivity(Activity::class.java).setup()
    val activity = controller.get()
    val bitmap = Bitmap.createBitmap(320, 100, Bitmap.Config.ARGB_8888)
    try {
      val view = NativeTextInputView(activity)
      activity.setContentView(view)
      view.isCursorVisible = false

      fun render(text: String): IntArray {
        view.replaceText(text, 3)
        view.measure(
          MeasureSpec.makeMeasureSpec(bitmap.width, MeasureSpec.EXACTLY),
          MeasureSpec.makeMeasureSpec(bitmap.height, MeasureSpec.EXACTLY)
        )
        view.layout(0, 0, bitmap.width, bitmap.height)
        bitmap.eraseColor(0)
        view.draw(Canvas(bitmap))
        return IntArray(bitmap.width * bitmap.height).also {
          bitmap.getPixels(it, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        }
      }

      val empty = render("")
      assertEquals(0, view.selectionStart)
      val filled = render("draft")
      assertEquals(3, view.selectionStart)
      assertFalse("Draft text must paint", empty.contentEquals(filled))
      assertArrayEquals(filled, render("draft"))
      assertArrayEquals(empty, render(""))
      assertEquals(0, view.selectionStart)
    } finally {
      controller.pause().stop().destroy()
      bitmap.recycle()
    }
  }
}
